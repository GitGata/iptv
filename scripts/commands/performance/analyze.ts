import { Logger, Storage, Collection } from '@freearhey/core'
import { DataLoader, DataProcessor, PlaylistParser } from '../../core'
import { DATA_DIR, ROOT_DIR } from '../../constants'
import { Stream } from '../../models'
import { program } from 'commander'
import { performance } from 'perf_hooks'
import chalk from 'chalk'
import os from 'os'
import fs from 'fs/promises'
import path from 'path'

program
  .option('--iterations <number>', 'Number of test iterations', '3')
  .option('--sample-size <number>', 'Sample size for stream testing', '100')
  .option('--output <path>', 'Output file for detailed report')
  .option('--profile', 'Enable detailed profiling')
  .parse(process.argv)

interface PerformanceMetrics {
  operation: string
  iterations: number
  avgTime: number
  minTime: number
  maxTime: number
  totalTime: number
  throughput?: number
  memoryUsage?: {
    before: NodeJS.MemoryUsage
    after: NodeJS.MemoryUsage
    peak: NodeJS.MemoryUsage
  }
}

interface SystemInfo {
  platform: string
  arch: string
  cpus: number
  totalMemory: number
  freeMemory: number
  nodeVersion: string
  v8Version: string
  loadAverage: number[]
}

interface AnalysisReport {
  timestamp: string
  systemInfo: SystemInfo
  metrics: PerformanceMetrics[]
  recommendations: string[]
  totalStreams: number
  fileStats: {
    totalFiles: number
    totalSize: number
    avgFileSize: number
  }
}

class PerformanceAnalyzer {
  private logger: Logger
  private iterations: number
  private sampleSize: number
  private enableProfiling: boolean

  constructor(options: {
    iterations: number
    sampleSize: number
    enableProfiling: boolean
  }) {
    this.logger = new Logger()
    this.iterations = options.iterations
    this.sampleSize = options.sampleSize
    this.enableProfiling = options.enableProfiling
  }

  async benchmark<T>(
    operation: string,
    fn: () => Promise<T>,
    dataSize?: number
  ): Promise<PerformanceMetrics> {
    this.logger.info(`🔄 Benchmarking: ${operation}`)
    
    const times: number[] = []
    let memoryBefore: NodeJS.MemoryUsage | undefined
    let memoryAfter: NodeJS.MemoryUsage | undefined
    let memoryPeak: NodeJS.MemoryUsage | undefined

    // Warmup run
    await fn()
    
    // Force garbage collection if possible
    if (global.gc) {
      global.gc()
    }

    for (let i = 0; i < this.iterations; i++) {
      this.logger.info(`  Iteration ${i + 1}/${this.iterations}`)
      
      if (i === 0) {
        memoryBefore = process.memoryUsage()
      }

      const startTime = performance.now()
      await fn()
      const endTime = performance.now()
      
      const iterationTime = endTime - startTime
      times.push(iterationTime)
      
      if (this.enableProfiling) {
        const currentMemory = process.memoryUsage()
        if (!memoryPeak || currentMemory.heapUsed > memoryPeak.heapUsed) {
          memoryPeak = currentMemory
        }
      }
      
      if (i === this.iterations - 1) {
        memoryAfter = process.memoryUsage()
      }

      // Small delay between iterations
      await new Promise(resolve => setTimeout(resolve, 100))
    }

    const totalTime = times.reduce((sum, time) => sum + time, 0)
    const avgTime = totalTime / times.length
    const minTime = Math.min(...times)
    const maxTime = Math.max(...times)

    const metrics: PerformanceMetrics = {
      operation,
      iterations: this.iterations,
      avgTime,
      minTime,
      maxTime,
      totalTime,
      throughput: dataSize ? dataSize / (avgTime / 1000) : undefined,
      memoryUsage: (memoryBefore && memoryAfter && memoryPeak) ? {
        before: memoryBefore,
        after: memoryAfter,
        peak: memoryPeak
      } : undefined
    }

    this.logger.info(`  ✅ Average: ${avgTime.toFixed(2)}ms`)
    if (metrics.throughput) {
      this.logger.info(`  📈 Throughput: ${metrics.throughput.toFixed(2)} items/sec`)
    }

    return metrics
  }

  getSystemInfo(): SystemInfo {
    return {
      platform: os.platform(),
      arch: os.arch(),
      cpus: os.cpus().length,
      totalMemory: os.totalmem(),
      freeMemory: os.freemem(),
      nodeVersion: process.version,
      v8Version: process.versions.v8,
      loadAverage: os.loadavg()
    }
  }

  async analyzeFileSystem(): Promise<{
    totalFiles: number
    totalSize: number
    avgFileSize: number
  }> {
    this.logger.info('📁 Analyzing file system...')
    
    const streamsDir = './streams'
    let totalFiles = 0
    let totalSize = 0

    try {
      const files = await fs.readdir(streamsDir)
      
      for (const file of files) {
        if (file.endsWith('.m3u')) {
          totalFiles++
          const filePath = path.join(streamsDir, file)
          const stats = await fs.stat(filePath)
          totalSize += stats.size
        }
      }
    } catch (error) {
      this.logger.warn('Failed to analyze file system:', error)
    }

    return {
      totalFiles,
      totalSize,
      avgFileSize: totalFiles > 0 ? totalSize / totalFiles : 0
    }
  }

  generateRecommendations(
    metrics: PerformanceMetrics[],
    systemInfo: SystemInfo,
    totalStreams: number
  ): string[] {
    const recommendations: string[] = []

    // Memory recommendations
    const memoryUsageGB = systemInfo.totalMemory / (1024 ** 3)
    const freeMemoryPercent = (systemInfo.freeMemory / systemInfo.totalMemory) * 100

    if (freeMemoryPercent < 20) {
      recommendations.push('⚠️  Low free memory detected. Consider increasing system memory or optimizing memory usage.')
    }

    if (memoryUsageGB < 4) {
      recommendations.push('💾 System has limited memory. Consider using file-based caching instead of memory caching.')
    }

    // CPU recommendations
    if (systemInfo.cpus < 4) {
      recommendations.push('🔧 Limited CPU cores detected. Consider using fewer worker processes for parallel operations.')
    } else if (systemInfo.cpus >= 8) {
      recommendations.push('🚀 Multiple CPU cores available. Increase worker processes for better parallel performance.')
    }

    // Performance-based recommendations
    const parseMetrics = metrics.find(m => m.operation.includes('parse'))
    if (parseMetrics && parseMetrics.avgTime > 5000) {
      recommendations.push('🐌 Playlist parsing is slow. Consider implementing streaming parsers or splitting large files.')
    }

    const validateMetrics = metrics.find(m => m.operation.includes('validate'))
    if (validateMetrics && validateMetrics.avgTime > 10000) {
      recommendations.push('⏱️  Stream validation is slow. Increase concurrent connections or implement better caching.')
    }

    // Scale-based recommendations
    if (totalStreams > 10000) {
      recommendations.push('📈 Large dataset detected. Consider implementing database storage for better performance.')
      recommendations.push('🔄 Use Redis for caching instead of file-based cache for better performance.')
    }

    if (totalStreams > 50000) {
      recommendations.push('🏗️  Very large dataset. Consider microservices architecture and load balancing.')
    }

    // Load average recommendations
    const loadAvg = systemInfo.loadAverage[0]
    if (loadAvg > systemInfo.cpus) {
      recommendations.push('📊 High system load detected. Consider reducing concurrent operations or upgrading hardware.')
    }

    return recommendations
  }

  async runFullAnalysis(): Promise<AnalysisReport> {
    this.logger.info(chalk.blue('🔍 Starting comprehensive performance analysis...'))

    const systemInfo = this.getSystemInfo()
    this.logger.info(`💻 System: ${systemInfo.platform} ${systemInfo.arch}, ${systemInfo.cpus} CPUs, ${(systemInfo.totalMemory / (1024 ** 3)).toFixed(1)}GB RAM`)

    const metrics: PerformanceMetrics[] = []

    // 1. Data Loading Performance
    const dataLoadMetrics = await this.benchmark(
      'Data Loading (API)',
      async () => {
        const processor = new DataProcessor()
        const dataStorage = new Storage(DATA_DIR)
        const loader = new DataLoader({ storage: dataStorage })
        await loader.load()
      }
    )
    metrics.push(dataLoadMetrics)

    // 2. Data Processing Performance
    const dataProcessMetrics = await this.benchmark(
      'Data Processing',
      async () => {
        const processor = new DataProcessor()
        const dataStorage = new Storage(DATA_DIR)
        const loader = new DataLoader({ storage: dataStorage })
        const data = await loader.load()
        processor.process(data)
      }
    )
    metrics.push(dataProcessMetrics)

    // 3. Playlist Parsing Performance
    let totalStreams = 0
    const parseMetrics = await this.benchmark(
      'Playlist Parsing',
      async () => {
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

        // Parse a subset of files for performance testing
        const files = await rootStorage.list('streams/**/*.m3u')
        const sampleFiles = files.slice(0, Math.min(10, files.length))
        const streams = await parser.parse(sampleFiles)
        totalStreams = streams.count()
        
        return streams
      },
      totalStreams
    )
    metrics.push(parseMetrics)

    // 4. Stream Processing Performance
    if (totalStreams > 0) {
      const sampleStreams = Math.min(this.sampleSize, totalStreams)
      const processMetrics = await this.benchmark(
        `Stream Processing (${sampleStreams} streams)`,
        async () => {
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
          const streams = await parser.parse(files.slice(0, 1)) // Single file for testing
          
          // Process streams (normalize, deduplicate, sort)
          const processedStreams = streams
            .toArray()
            .slice(0, sampleStreams)
            .map(stream => {
              stream.normalizeURL()
              return stream
            })
            .filter((stream, index, arr) => 
              arr.findIndex(s => s.url === stream.url) === index
            )
            .sort((a, b) => a.name.localeCompare(b.name))

          return processedStreams
        },
        sampleStreams
      )
      metrics.push(processMetrics)
    }

    // 5. File System Analysis
    const fileStats = await this.analyzeFileSystem()

    // Generate recommendations
    const recommendations = this.generateRecommendations(metrics, systemInfo, totalStreams)

    const report: AnalysisReport = {
      timestamp: new Date().toISOString(),
      systemInfo,
      metrics,
      recommendations,
      totalStreams,
      fileStats
    }

    return report
  }

  formatReport(report: AnalysisReport): string {
    let output = chalk.blue('📊 PERFORMANCE ANALYSIS REPORT\n')
    output += chalk.gray('='.repeat(50)) + '\n\n'

    // System Information
    output += chalk.cyan('🖥️  System Information:\n')
    output += `   Platform: ${report.systemInfo.platform} ${report.systemInfo.arch}\n`
    output += `   CPUs: ${report.systemInfo.cpus}\n`
    output += `   Memory: ${(report.systemInfo.totalMemory / (1024 ** 3)).toFixed(1)}GB total, ${(report.systemInfo.freeMemory / (1024 ** 3)).toFixed(1)}GB free\n`
    output += `   Node.js: ${report.systemInfo.nodeVersion}\n`
    output += `   V8: ${report.systemInfo.v8Version}\n`
    output += `   Load Average: ${report.systemInfo.loadAverage.map(l => l.toFixed(2)).join(', ')}\n\n`

    // File Statistics
    output += chalk.cyan('📁 File Statistics:\n')
    output += `   Total M3U files: ${report.fileStats.totalFiles}\n`
    output += `   Total size: ${this.formatBytes(report.fileStats.totalSize)}\n`
    output += `   Average file size: ${this.formatBytes(report.fileStats.avgFileSize)}\n`
    output += `   Total streams: ${report.totalStreams.toLocaleString()}\n\n`

    // Performance Metrics
    output += chalk.cyan('⚡ Performance Metrics:\n')
    for (const metric of report.metrics) {
      output += `   ${metric.operation}:\n`
      output += `     • Average time: ${metric.avgTime.toFixed(2)}ms\n`
      output += `     • Min/Max: ${metric.minTime.toFixed(2)}ms / ${metric.maxTime.toFixed(2)}ms\n`
      if (metric.throughput) {
        output += `     • Throughput: ${metric.throughput.toFixed(2)} items/sec\n`
      }
      if (metric.memoryUsage) {
        const heapDelta = metric.memoryUsage.after.heapUsed - metric.memoryUsage.before.heapUsed
        output += `     • Memory delta: ${this.formatBytes(heapDelta)}\n`
        output += `     • Peak memory: ${this.formatBytes(metric.memoryUsage.peak.heapUsed)}\n`
      }
      output += '\n'
    }

    // Recommendations
    if (report.recommendations.length > 0) {
      output += chalk.cyan('💡 Recommendations:\n')
      for (const recommendation of report.recommendations) {
        output += `   ${recommendation}\n`
      }
      output += '\n'
    }

    output += chalk.gray('Generated: ' + report.timestamp)

    return output
  }

  private formatBytes(bytes: number): string {
    const sizes = ['B', 'KB', 'MB', 'GB']
    if (bytes === 0) return '0 B'
    
    const i = Math.floor(Math.log(bytes) / Math.log(1024))
    return `${(bytes / Math.pow(1024, i)).toFixed(1)} ${sizes[i]}`
  }
}

async function main() {
  const options = program.opts()
  
  const analyzer = new PerformanceAnalyzer({
    iterations: parseInt(options.iterations),
    sampleSize: parseInt(options.sampleSize),
    enableProfiling: options.profile
  })

  const report = await analyzer.runFullAnalysis()
  const formattedReport = analyzer.formatReport(report)

  console.log(formattedReport)

  // Save to file if requested
  if (options.output) {
    try {
      await fs.writeFile(options.output, JSON.stringify(report, null, 2))
      console.log(chalk.green(`\n📄 Detailed report saved to: ${options.output}`))
    } catch (error) {
      console.warn(chalk.yellow(`⚠️  Failed to save report: ${error}`))
    }
  }

  console.log(chalk.green('\n✅ Performance analysis completed!'))
}

main().catch(error => {
  console.error(chalk.red('❌ Performance analysis failed:'), error)
  process.exit(1)
})