import { Logger, Storage, Collection, Dictionary } from '@freearhey/core'
import { DataLoader, DataProcessor, PlaylistParser } from '../../core'
import { DataProcessorData } from '../../types/dataProcessor'
import { DATA_DIR, ROOT_DIR } from '../../constants'
import { DataLoaderData } from '../../types/dataLoader'
import { BlocklistRecord, Stream } from '../../models'
import { StreamValidationCache } from '../../utils/cache'
import { program } from 'commander'
import pLimit from 'p-limit'
import axios from 'axios'
import chalk from 'chalk'
import { performance } from 'perf_hooks'
import fs from 'fs/promises'
import path from 'path'

program
  .argument('[filepath]', 'Path to file to validate')
  .option('-c, --concurrent <number>', 'Number of concurrent validations', '20')
  .option('--skip-cache', 'Skip cache and validate all streams')
  .option('--deep-validation', 'Perform deep stream quality analysis')
  .option('--timeout <number>', 'Request timeout in seconds', '10')
  .option('--export-report', 'Export detailed validation report')
  .parse(process.argv)

interface ValidationResult {
  stream: Stream
  isValid: boolean
  status: 'online' | 'offline' | 'error' | 'cached'
  responseTime: number
  quality?: {
    resolution?: string
    bitrate?: number
    codec?: string
    fps?: number
  }
  errorDetails?: {
    message: string
    code?: string
    httpStatus?: number
  }
  cacheHit: boolean
  lastChecked: number
}

interface ValidationStats {
  total: number
  valid: number
  invalid: number
  cached: number
  errors: number
  avgResponseTime: number
  totalResponseTime: number
  duplicates: number
  blocklisted: number
}

class EnhancedStreamValidator {
  private cache: StreamValidationCache
  private concurrency: number
  private timeout: number
  private deepValidation: boolean
  private skipCache: boolean

  constructor(options: {
    concurrency?: number
    timeout?: number
    deepValidation?: boolean
    skipCache?: boolean
  } = {}) {
    this.cache = new StreamValidationCache()
    this.concurrency = options.concurrency || 20
    this.timeout = (options.timeout || 10) * 1000
    this.deepValidation = options.deepValidation || false
    this.skipCache = options.skipCache || false
  }

  async validateStream(stream: Stream): Promise<ValidationResult> {
    const startTime = performance.now()
    
    // Check cache first (unless skipped)
    if (!this.skipCache) {
      const cachedResult = await this.cache.getStreamResult(stream.url)
      if (cachedResult && Date.now() - cachedResult.lastCheck < 1800000) { // 30 minutes
        return {
          stream,
          isValid: cachedResult.status === 'online',
          status: 'cached',
          responseTime: cachedResult.responseTime,
          quality: cachedResult.quality,
          errorDetails: cachedResult.errorMessage ? { message: cachedResult.errorMessage } : undefined,
          cacheHit: true,
          lastChecked: cachedResult.lastCheck
        }
      }
    }

    try {
      const response = await axios.head(stream.url, {
        timeout: this.timeout,
        validateStatus: () => true, // Don't throw on HTTP errors
        maxRedirects: 5,
        headers: {
          'User-Agent': 'Mozilla/5.0 (compatible; IPTV-Validator/1.0)',
          'Accept': '*/*'
        }
      })

      const responseTime = performance.now() - startTime
      const isValid = response.status >= 200 && response.status < 400

      let quality = {}
      if (isValid && this.deepValidation) {
        quality = await this.analyzeStreamQuality(stream.url)
      }

      const result: ValidationResult = {
        stream,
        isValid,
        status: isValid ? 'online' : 'offline',
        responseTime,
        quality,
        errorDetails: !isValid ? {
          message: `HTTP ${response.status}: ${response.statusText}`,
          httpStatus: response.status
        } : undefined,
        cacheHit: false,
        lastChecked: Date.now()
      }

      // Cache the result
      await this.cache.cacheStreamResult(stream.url, {
        status: result.status as 'online' | 'offline',
        responseTime: result.responseTime,
        quality: result.quality,
        errorMessage: result.errorDetails?.message
      })

      return result

    } catch (error) {
      const responseTime = performance.now() - startTime
      const errorMessage = error instanceof Error ? error.message : 'Unknown error'
      
      const result: ValidationResult = {
        stream,
        isValid: false,
        status: 'error',
        responseTime,
        errorDetails: {
          message: errorMessage,
          code: error instanceof Error && 'code' in error ? String(error.code) : undefined
        },
        cacheHit: false,
        lastChecked: Date.now()
      }

      // Cache error result
      await this.cache.cacheStreamResult(stream.url, {
        status: 'error',
        responseTime: result.responseTime,
        quality: {},
        errorMessage: errorMessage
      })

      return result
    }
  }

  private async analyzeStreamQuality(url: string): Promise<{
    resolution?: string
    bitrate?: number
    codec?: string
    fps?: number
  }> {
    try {
      // Try to get stream info with a quick GET request to first few bytes
      const response = await axios.get(url, {
        timeout: 5000,
        responseType: 'stream',
        headers: {
          'Range': 'bytes=0-8192', // First 8KB
          'User-Agent': 'Mozilla/5.0 (compatible; IPTV-Validator/1.0)'
        }
      })

      // Analyze response headers for quality hints
      const contentType = response.headers['content-type'] || ''
      const quality: any = {}

      if (contentType.includes('video')) {
        // Extract codec information from content type
        if (contentType.includes('h264')) quality.codec = 'H.264'
        else if (contentType.includes('h265')) quality.codec = 'H.265'
        else if (contentType.includes('vp9')) quality.codec = 'VP9'
        else if (contentType.includes('av1')) quality.codec = 'AV1'
      }

      // Try to extract resolution from URL patterns
      const resolutionMatch = url.match(/(\d{3,4})[p|i]/i)
      if (resolutionMatch) {
        quality.resolution = `${resolutionMatch[1]}p`
      }

      // Estimate bitrate from URL patterns
      const bitrateMatch = url.match(/(\d+)k/i)
      if (bitrateMatch) {
        quality.bitrate = parseInt(bitrateMatch[1]) * 1000
      }

      return quality
    } catch (error) {
      return {}
    }
  }

  async validateStreams(streams: Stream[]): Promise<ValidationResult[]> {
    const limit = pLimit(this.concurrency)
    
    const promises = streams.map(stream =>
      limit(() => this.validateStream(stream))
    )

    return Promise.all(promises)
  }
}

async function main() {
  const options = program.opts()
  const logger = new Logger()

  logger.info(chalk.blue('🔍 Starting enhanced playlist validation...'))

  // Load data
  logger.info('📊 Loading data from API...')
  const processor = new DataProcessor()
  const dataStorage = new Storage(DATA_DIR)
  const loader = new DataLoader({ storage: dataStorage })
  const data: DataLoaderData = await loader.load()
  const {
    channelsKeyById,
    feedsGroupedByChannelId,
    blocklistRecordsGroupedByChannelId
  }: DataProcessorData = processor.process(data)

  // Load streams
  logger.info('📺 Loading streams...')
  const rootStorage = new Storage(ROOT_DIR)
  const parser = new PlaylistParser({
    storage: rootStorage,
    channelsKeyById,
    feedsGroupedByChannelId
  })
  const files = program.args.length ? program.args : await rootStorage.list('streams/**/*.m3u')
  const streams = await parser.parse(files)
  logger.info(`🎯 Found ${chalk.green(streams.count())} streams to validate`)

  // Initialize validator
  const validator = new EnhancedStreamValidator({
    concurrency: parseInt(options.concurrent),
    timeout: parseInt(options.timeout),
    deepValidation: options.deepValidation,
    skipCache: options.skipCache
  })

  // Validation statistics
  const stats: ValidationStats = {
    total: 0,
    valid: 0,
    invalid: 0,
    cached: 0,
    errors: 0,
    avgResponseTime: 0,
    totalResponseTime: 0,
    duplicates: 0,
    blocklisted: 0
  }

  const validationResults: ValidationResult[] = []
  const errors = new Collection()
  const warnings = new Collection()
  
  // Group streams by file for processing
  const streamsGroupedByFilepath = streams.groupBy((stream: Stream) => stream.getFilepath())

  logger.info(`⚡ Using ${options.concurrent} concurrent connections with ${options.timeout}s timeout`)
  if (options.deepValidation) {
    logger.info(chalk.yellow('🔬 Deep validation enabled - this will take longer but provide quality metrics'))
  }

  for (const filepath of streamsGroupedByFilepath.keys()) {
    const fileStreams = streamsGroupedByFilepath.get(filepath)
    if (!fileStreams) continue

    logger.info(`\n📁 Validating ${chalk.cyan(filepath)} (${fileStreams.length} streams)`)

    const log = new Collection()
    const urlBuffer = new Dictionary()
    const fileValidationResults: ValidationResult[] = []

    // Check for duplicates and blocklist issues first
    fileStreams.forEach((stream: Stream) => {
      stats.total++

      // Check channel existence
      if (stream.channelId) {
        const channel = channelsKeyById.get(stream.channelId)
        if (!channel) {
          log.add({
            type: 'warning',
            line: stream.getLine(),
            message: `"${stream.id}" is not in the database`
          })
        }
      }

      // Check for duplicates
      const duplicate = stream.url && urlBuffer.has(stream.url)
      if (duplicate) {
        stats.duplicates++
        log.add({
          type: 'warning',
          line: stream.getLine(),
          message: `"${stream.url}" is already on the playlist`
        })
      } else {
        urlBuffer.set(stream.url, true)
      }

      // Check blocklist
      const blocklistRecords = stream.channel
        ? new Collection(blocklistRecordsGroupedByChannelId.get(stream.channel.id))
        : new Collection()

      blocklistRecords.forEach((blocklistRecord: BlocklistRecord) => {
        stats.blocklisted++
        if (blocklistRecord.reason === 'dmca') {
          log.add({
            type: 'error',
            line: stream.getLine(),
            message: `"${blocklistRecord.channelId}" is on the blocklist due to claims of copyright holders (${blocklistRecord.ref})`
          })
        } else if (blocklistRecord.reason === 'nsfw') {
          log.add({
            type: 'error',
            line: stream.getLine(),
            message: `"${blocklistRecord.channelId}" is on the blocklist due to NSFW content (${blocklistRecord.ref})`
          })
        }
      })
    })

    // Validate stream URLs
    const streamsArray = fileStreams.filter(stream => stream.url && !urlBuffer.get(stream.url + '_processed'))
    if (streamsArray.length > 0) {
      logger.info(`🌐 Validating ${streamsArray.length} unique stream URLs...`)
      
      const startTime = performance.now()
      const results = await validator.validateStreams(streamsArray)
      const endTime = performance.now()
      
      logger.info(`⚡ Validation completed in ${chalk.blue(((endTime - startTime) / 1000).toFixed(2))}s`)

      // Process results
      results.forEach(result => {
        fileValidationResults.push(result)
        validationResults.push(result)
        
        if (result.cacheHit) {
          stats.cached++
        }

        stats.totalResponseTime += result.responseTime

        if (result.isValid) {
          stats.valid++
        } else {
          stats.invalid++
          
          if (result.status === 'error') {
            stats.errors++
            log.add({
              type: 'error',
              line: result.stream.getLine(),
              message: `Stream validation failed: ${result.errorDetails?.message}`
            })
          } else {
            log.add({
              type: 'warning',
              line: result.stream.getLine(),
              message: `Stream is offline: ${result.errorDetails?.message || 'No response'}`
            })
          }
        }

        // Mark as processed
        urlBuffer.set(result.stream.url + '_processed', true)
      })
    }

    // Display file results
    if (log.notEmpty()) {
      console.log(`\n${chalk.underline(filepath)}`)

      log.forEach((logItem: any) => {
        const position = logItem.line.toString().padEnd(6, ' ')
        const type = logItem.type.padEnd(9, ' ')
        const status = logItem.type === 'error' ? chalk.red(type) : chalk.yellow(type)

        console.log(` ${chalk.gray(position)}${status}${logItem.message}`)
      })

      errors = errors.concat(log.filter((logItem: any) => logItem.type === 'error'))
      warnings = warnings.concat(log.filter((logItem: any) => logItem.type === 'warning'))
    }

    // File-specific stats
    const fileStats = {
      total: fileStreams.length,
      validated: fileValidationResults.length,
      valid: fileValidationResults.filter(r => r.isValid).length,
      cached: fileValidationResults.filter(r => r.cacheHit).length
    }

    console.log(chalk.gray(`   📊 File stats: ${fileStats.validated}/${fileStats.total} validated, ${fileStats.valid} valid, ${fileStats.cached} from cache`))
  }

  // Calculate final statistics
  stats.avgResponseTime = stats.totalResponseTime / Math.max(stats.total - stats.cached, 1)

  // Print comprehensive results
  console.log('\n' + chalk.green('✅ Enhanced validation completed!'))
  console.log(chalk.cyan('📊 Detailed Statistics:'))
  console.log(`   • Total streams: ${chalk.green(stats.total.toLocaleString())}`)
  console.log(`   • Valid streams: ${chalk.green(stats.valid.toLocaleString())} (${(stats.valid / stats.total * 100).toFixed(1)}%)`)
  console.log(`   • Invalid streams: ${chalk.red(stats.invalid.toLocaleString())} (${(stats.invalid / stats.total * 100).toFixed(1)}%)`)
  console.log(`   • Cache hits: ${chalk.blue(stats.cached.toLocaleString())} (${(stats.cached / stats.total * 100).toFixed(1)}%)`)
  console.log(`   • Network errors: ${chalk.red(stats.errors.toLocaleString())}`)
  console.log(`   • Duplicate URLs: ${chalk.yellow(stats.duplicates.toLocaleString())}`)
  console.log(`   • Blocklisted: ${chalk.red(stats.blocklisted.toLocaleString())}`)
  console.log(`   • Avg response time: ${chalk.blue(stats.avgResponseTime.toFixed(0))}ms`)

  // Export detailed report if requested
  if (options.exportReport) {
    await exportValidationReport(validationResults, stats)
  }

  // Print summary
  if (errors.count() || warnings.count()) {
    console.log(
      chalk.red(
        `\n❌ ${errors.count() + warnings.count()} problems found (${errors.count()} errors, ${warnings.count()} warnings)`
      )
    )

    if (errors.count()) {
      process.exit(1)
    }
  } else {
    console.log(chalk.green('\n🎉 All validations passed!'))
  }
}

async function exportValidationReport(
  results: ValidationResult[],
  stats: ValidationStats
): Promise<void> {
  const reportData = {
    timestamp: new Date().toISOString(),
    summary: stats,
    results: results.map(result => ({
      url: result.stream.url,
      name: result.stream.name,
      status: result.status,
      isValid: result.isValid,
      responseTime: result.responseTime,
      quality: result.quality,
      errorDetails: result.errorDetails,
      cacheHit: result.cacheHit,
      lastChecked: new Date(result.lastChecked).toISOString()
    }))
  }

  const reportPath = path.join('./temp', `validation-report-${Date.now()}.json`)
  
  try {
    await fs.mkdir('./temp', { recursive: true })
    await fs.writeFile(reportPath, JSON.stringify(reportData, null, 2))
    console.log(chalk.green(`📄 Detailed report exported to: ${reportPath}`))
  } catch (error) {
    console.warn(chalk.yellow(`⚠️  Failed to export report: ${error}`))
  }
}

main().catch(error => {
  console.error(chalk.red('❌ Validation failed:'), error)
  process.exit(1)
})