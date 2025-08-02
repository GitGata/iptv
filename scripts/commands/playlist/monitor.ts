import { Logger, Storage, Collection } from '@freearhey/core'
import { DataLoader, DataProcessor, PlaylistParser } from '../../core'
import { DATA_DIR, ROOT_DIR } from '../../constants'
import { Stream } from '../../models'
import { StreamValidationCache } from '../../utils/cache'
import { program } from 'commander'
import { register, collectDefaultMetrics, Gauge, Counter, Histogram } from 'prom-client'
import fastify from 'fastify'
import cron from 'node-cron'
import WebSocket from 'ws'
import axios from 'axios'
import chalk from 'chalk'
import fs from 'fs/promises'
import path from 'path'

// Prometheus metrics
const streamStatusGauge = new Gauge({
  name: 'iptv_stream_status',
  help: 'Status of IPTV streams (1=online, 0=offline)',
  labelNames: ['url', 'name', 'country', 'category']
})

const streamResponseTimeHistogram = new Histogram({
  name: 'iptv_stream_response_time_seconds',
  help: 'Response time of IPTV streams in seconds',
  labelNames: ['url', 'name'],
  buckets: [0.1, 0.5, 1, 2, 5, 10, 30]
})

const validationCounter = new Counter({
  name: 'iptv_validations_total',
  help: 'Total number of stream validations',
  labelNames: ['status', 'result']
})

const errorCounter = new Counter({
  name: 'iptv_errors_total',
  help: 'Total number of errors',
  labelNames: ['type', 'source']
})

// Enable default metrics
collectDefaultMetrics({ register })

program
  .option('-p, --port <number>', 'Monitoring server port', '3001')
  .option('-i, --interval <number>', 'Check interval in minutes', '15')
  .option('--webhook <url>', 'Webhook URL for alerts')
  .option('--concurrent <number>', 'Concurrent validations', '50')
  .option('--disable-web', 'Disable web interface')
  .parse(process.argv)

interface StreamHealth {
  stream: Stream
  status: 'online' | 'offline' | 'error' | 'unknown'
  lastCheck: number
  responseTime: number
  uptime: number // Percentage uptime over last 24h
  errorCount: number
  consecutiveErrors: number
  quality?: {
    resolution?: string
    bitrate?: number
    codec?: string
  }
  alerts: Alert[]
}

interface Alert {
  id: string
  type: 'stream_down' | 'high_response_time' | 'multiple_failures' | 'quality_degraded'
  message: string
  severity: 'low' | 'medium' | 'high' | 'critical'
  timestamp: number
  acknowledged: boolean
}

interface MonitoringStats {
  totalStreams: number
  onlineStreams: number
  offlineStreams: number
  errorStreams: number
  avgResponseTime: number
  uptimePercentage: number
  lastUpdateTime: number
  checkInterval: number
  alerts: Alert[]
}

class StreamMonitor {
  private cache: StreamValidationCache
  private streams: Collection<Stream>
  private streamHealth: Map<string, StreamHealth>
  private logger: Logger
  private wss?: WebSocket.Server
  private alerts: Alert[]
  private webhookUrl?: string
  private checkInterval: number
  private concurrent: number

  constructor(options: {
    checkInterval: number
    webhookUrl?: string
    concurrent: number
  }) {
    this.cache = new StreamValidationCache()
    this.streams = new Collection()
    this.streamHealth = new Map()
    this.logger = new Logger()
    this.alerts = []
    this.webhookUrl = options.webhookUrl
    this.checkInterval = options.checkInterval
    this.concurrent = options.concurrent
  }

  async initialize(): Promise<void> {
    this.logger.info('🔄 Initializing stream monitor...')

    // Load streams
    const processor = new DataProcessor()
    const dataStorage = new Storage(DATA_DIR)
    const loader = new DataLoader({ storage: dataStorage })
    const data = await loader.load()
    const { channelsKeyById, feedsGroupedByChannelId } = processor.process(data)

    const rootStorage = new Storage(ROOT_DIR)
    const parser = new PlaylistParser({
      storage: rootStorage,
      channelsKeyById,
      feedsGroupedByChannelId
    })

    const files = await rootStorage.list('streams/**/*.m3u')
    this.streams = await parser.parse(files)

    // Initialize stream health tracking
    this.streams.forEach((stream: Stream) => {
      this.streamHealth.set(stream.url, {
        stream,
        status: 'unknown',
        lastCheck: 0,
        responseTime: 0,
        uptime: 100,
        errorCount: 0,
        consecutiveErrors: 0,
        alerts: []
      })
    })

    this.logger.info(`📊 Initialized monitoring for ${this.streams.count()} streams`)
  }

  async checkStreamHealth(stream: Stream): Promise<StreamHealth> {
    const startTime = Date.now()
    const health = this.streamHealth.get(stream.url)!
    
    try {
      // Check cache first
      const cached = await this.cache.getStreamResult(stream.url)
      if (cached && Date.now() - cached.lastCheck < 300000) { // 5 minutes
        health.status = cached.status
        health.responseTime = cached.responseTime
        health.quality = cached.quality
        health.lastCheck = cached.lastCheck
        
        if (health.status === 'online') {
          health.consecutiveErrors = 0
        } else {
          health.consecutiveErrors++
          health.errorCount++
        }

        return health
      }

      // Perform actual check
      const response = await axios.head(stream.url, {
        timeout: 10000,
        validateStatus: () => true,
        maxRedirects: 3,
        headers: {
          'User-Agent': 'Mozilla/5.0 (compatible; IPTV-Monitor/1.0)'
        }
      })

      const responseTime = Date.now() - startTime
      const isOnline = response.status >= 200 && response.status < 400

      health.status = isOnline ? 'online' : 'offline'
      health.responseTime = responseTime
      health.lastCheck = Date.now()

      if (isOnline) {
        health.consecutiveErrors = 0
      } else {
        health.consecutiveErrors++
        health.errorCount++
      }

      // Cache result
      await this.cache.cacheStreamResult(stream.url, {
        status: health.status,
        responseTime: health.responseTime,
        quality: health.quality || {},
        errorMessage: isOnline ? undefined : `HTTP ${response.status}`
      })

      // Update metrics
      streamStatusGauge.set(
        { url: stream.url, name: stream.name, country: stream.getCountryCode(), category: stream.getCategory() },
        isOnline ? 1 : 0
      )
      
      streamResponseTimeHistogram.observe(
        { url: stream.url, name: stream.name },
        responseTime / 1000
      )

      validationCounter.inc({ status: health.status, result: isOnline ? 'success' : 'failure' })

      // Check for alerts
      await this.checkAlerts(health)

      return health

    } catch (error) {
      const responseTime = Date.now() - startTime
      health.status = 'error'
      health.responseTime = responseTime
      health.lastCheck = Date.now()
      health.consecutiveErrors++
      health.errorCount++

      const errorMessage = error instanceof Error ? error.message : 'Unknown error'
      
      await this.cache.cacheStreamResult(stream.url, {
        status: 'error',
        responseTime: responseTime,
        quality: {},
        errorMessage
      })

      errorCounter.inc({ type: 'network', source: 'monitor' })

      await this.checkAlerts(health)
      return health
    }
  }

  async checkAlerts(health: StreamHealth): Promise<void> {
    const alerts: Alert[] = []

    // Stream down alert
    if (health.status !== 'online' && health.consecutiveErrors >= 3) {
      alerts.push({
        id: `stream_down_${health.stream.url}`,
        type: 'stream_down',
        message: `Stream "${health.stream.name}" has been down for ${health.consecutiveErrors} consecutive checks`,
        severity: health.consecutiveErrors >= 10 ? 'critical' : 'high',
        timestamp: Date.now(),
        acknowledged: false
      })
    }

    // High response time alert
    if (health.responseTime > 5000 && health.status === 'online') {
      alerts.push({
        id: `high_response_${health.stream.url}`,
        type: 'high_response_time',
        message: `Stream "${health.stream.name}" has high response time: ${health.responseTime}ms`,
        severity: health.responseTime > 10000 ? 'high' : 'medium',
        timestamp: Date.now(),
        acknowledged: false
      })
    }

    // Multiple failures alert
    if (health.errorCount > 5) {
      alerts.push({
        id: `multiple_failures_${health.stream.url}`,
        type: 'multiple_failures',
        message: `Stream "${health.stream.name}" has ${health.errorCount} total errors`,
        severity: 'medium',
        timestamp: Date.now(),
        acknowledged: false
      })
    }

    // Add new alerts
    for (const alert of alerts) {
      if (!this.alerts.find(a => a.id === alert.id)) {
        this.alerts.push(alert)
        health.alerts.push(alert)
        await this.sendAlert(alert)
      }
    }
  }

  async sendAlert(alert: Alert): Promise<void> {
    this.logger.warn(`🚨 ${alert.severity.toUpperCase()}: ${alert.message}`)

    // Send to webhook if configured
    if (this.webhookUrl) {
      try {
        await axios.post(this.webhookUrl, {
          text: `IPTV Monitor Alert`,
          attachments: [{
            color: this.getAlertColor(alert.severity),
            fields: [
              { title: 'Type', value: alert.type, short: true },
              { title: 'Severity', value: alert.severity, short: true },
              { title: 'Message', value: alert.message, short: false },
              { title: 'Time', value: new Date(alert.timestamp).toISOString(), short: true }
            ]
          }]
        })
      } catch (error) {
        this.logger.error('Failed to send webhook alert:', error)
      }
    }

    // Broadcast to WebSocket clients
    if (this.wss) {
      const message = JSON.stringify({
        type: 'alert',
        alert
      })
      
      this.wss.clients.forEach(client => {
        if (client.readyState === WebSocket.OPEN) {
          client.send(message)
        }
      })
    }
  }

  private getAlertColor(severity: string): string {
    switch (severity) {
      case 'critical': return '#ff0000'
      case 'high': return '#ff8800'
      case 'medium': return '#ffaa00'
      case 'low': return '#ffdd00'
      default: return '#cccccc'
    }
  }

  async runHealthCheck(): Promise<void> {
    this.logger.info(`🔍 Starting health check for ${this.streams.count()} streams...`)
    const startTime = Date.now()

    // Process streams in batches
    const streamArray = this.streams.toArray()
    const batchSize = this.concurrent
    const batches: Stream[][] = []

    for (let i = 0; i < streamArray.length; i += batchSize) {
      batches.push(streamArray.slice(i, i + batchSize))
    }

    let processedStreams = 0
    let onlineCount = 0
    let offlineCount = 0
    let errorCount = 0

    for (const batch of batches) {
      const promises = batch.map(stream => this.checkStreamHealth(stream))
      const results = await Promise.all(promises)

      results.forEach(health => {
        switch (health.status) {
          case 'online': onlineCount++; break
          case 'offline': offlineCount++; break
          case 'error': errorCount++; break
        }
      })

      processedStreams += batch.length
      
      // Progress update
      const progress = (processedStreams / streamArray.length * 100).toFixed(1)
      this.logger.info(`📈 Progress: ${progress}% (${processedStreams}/${streamArray.length})`)
    }

    const totalTime = Date.now() - startTime
    const rate = streamArray.length / (totalTime / 1000)

    this.logger.info(`✅ Health check completed in ${(totalTime / 1000).toFixed(2)}s`)
    this.logger.info(`📊 Results: ${onlineCount} online, ${offlineCount} offline, ${errorCount} errors`)
    this.logger.info(`⚡ Rate: ${rate.toFixed(1)} streams/sec`)

    // Broadcast update to WebSocket clients
    if (this.wss) {
      const stats = this.getStats()
      const message = JSON.stringify({
        type: 'stats_update',
        stats
      })
      
      this.wss.clients.forEach(client => {
        if (client.readyState === WebSocket.OPEN) {
          client.send(message)
        }
      })
    }
  }

  getStats(): MonitoringStats {
    const healthArray = Array.from(this.streamHealth.values())
    
    return {
      totalStreams: healthArray.length,
      onlineStreams: healthArray.filter(h => h.status === 'online').length,
      offlineStreams: healthArray.filter(h => h.status === 'offline').length,
      errorStreams: healthArray.filter(h => h.status === 'error').length,
      avgResponseTime: healthArray.reduce((sum, h) => sum + h.responseTime, 0) / healthArray.length,
      uptimePercentage: healthArray.filter(h => h.status === 'online').length / healthArray.length * 100,
      lastUpdateTime: Date.now(),
      checkInterval: this.checkInterval,
      alerts: this.alerts.filter(a => !a.acknowledged)
    }
  }

  startWebServer(port: number): void {
    const server = fastify({ logger: false })

    // Metrics endpoint for Prometheus
    server.get('/metrics', async (request, reply) => {
      reply.type(register.contentType)
      return register.metrics()
    })

    // API endpoints
    server.get('/api/stats', async () => this.getStats())
    
    server.get('/api/streams', async () => {
      return Array.from(this.streamHealth.values()).map(health => ({
        url: health.stream.url,
        name: health.stream.name,
        status: health.status,
        responseTime: health.responseTime,
        lastCheck: health.lastCheck,
        consecutiveErrors: health.consecutiveErrors,
        quality: health.quality
      }))
    })

    server.get('/api/alerts', async () => this.alerts)
    
    server.post('/api/alerts/:id/acknowledge', async (request) => {
      const alertId = (request.params as any).id
      const alert = this.alerts.find(a => a.id === alertId)
      if (alert) {
        alert.acknowledged = true
      }
      return { success: true }
    })

    // WebSocket for real-time updates
    this.wss = new WebSocket.Server({ port: port + 1 })
    
    this.wss.on('connection', (ws) => {
      // Send initial stats
      ws.send(JSON.stringify({
        type: 'stats_update',
        stats: this.getStats()
      }))
    })

    server.listen({ port, host: '0.0.0.0' }, (err, address) => {
      if (err) {
        this.logger.error('Failed to start web server:', err)
        return
      }
      this.logger.info(`🌐 Monitoring server running at ${address}`)
      this.logger.info(`📊 Metrics available at ${address}/metrics`)
      this.logger.info(`🔌 WebSocket server running on port ${port + 1}`)
    })
  }

  startScheduler(): void {
    const cronPattern = `*/${this.checkInterval} * * * *`
    this.logger.info(`⏰ Scheduling health checks every ${this.checkInterval} minutes`)
    
    cron.schedule(cronPattern, async () => {
      await this.runHealthCheck()
    })
  }

  async exportHealthReport(): Promise<void> {
    const report = {
      timestamp: new Date().toISOString(),
      stats: this.getStats(),
      streams: Array.from(this.streamHealth.values()).map(health => ({
        url: health.stream.url,
        name: health.stream.name,
        country: health.stream.getCountryCode(),
        category: health.stream.getCategory(),
        status: health.status,
        responseTime: health.responseTime,
        uptime: health.uptime,
        errorCount: health.errorCount,
        consecutiveErrors: health.consecutiveErrors,
        lastCheck: new Date(health.lastCheck).toISOString(),
        quality: health.quality
      })),
      alerts: this.alerts
    }

    const reportPath = path.join('./temp', `health-report-${Date.now()}.json`)
    
    try {
      await fs.mkdir('./temp', { recursive: true })
      await fs.writeFile(reportPath, JSON.stringify(report, null, 2))
      this.logger.info(`📄 Health report exported to: ${reportPath}`)
    } catch (error) {
      this.logger.error('Failed to export health report:', error)
    }
  }
}

async function main() {
  const options = program.opts()
  const logger = new Logger()

  logger.info(chalk.blue('🚀 Starting IPTV Stream Monitor...'))

  const monitor = new StreamMonitor({
    checkInterval: parseInt(options.interval),
    webhookUrl: options.webhook,
    concurrent: parseInt(options.concurrent)
  })

  await monitor.initialize()

  // Start web server unless disabled
  if (!options.disableWeb) {
    monitor.startWebServer(parseInt(options.port))
  }

  // Run initial health check
  await monitor.runHealthCheck()

  // Start scheduler
  monitor.startScheduler()

  // Export reports every hour
  cron.schedule('0 * * * *', async () => {
    await monitor.exportHealthReport()
  })

  logger.info(chalk.green('✅ Monitor started successfully!'))
  logger.info(`📊 Monitoring ${monitor.getStats().totalStreams} streams`)
  logger.info(`⏰ Check interval: ${options.interval} minutes`)
  
  if (options.webhook) {
    logger.info(`🔔 Alerts will be sent to: ${options.webhook}`)
  }

  // Graceful shutdown
  process.on('SIGTERM', () => {
    logger.info('🛑 Shutting down monitor...')
    process.exit(0)
  })

  process.on('SIGINT', () => {
    logger.info('🛑 Shutting down monitor...')
    process.exit(0)
  })
}

main().catch(error => {
  console.error(chalk.red('❌ Monitor failed to start:'), error)
  process.exit(1)
})