import { Logger, Storage, Collection } from '@freearhey/core'
import { STREAMS_DIR, DATA_DIR } from '../../constants'
import { DataLoader, DataProcessor, PlaylistParser } from '../../core'
import { Stream, Playlist } from '../../models'
import { program } from 'commander'
import { DataLoaderData } from '../../types/dataLoader'
import { DataProcessorData } from '../../types/dataProcessor'
import cluster from 'cluster'
import os from 'os'
import pLimit from 'p-limit'
import { Worker, isMainThread, parentPort, workerData } from 'worker_threads'
import { performance } from 'perf_hooks'
import chalk from 'chalk'

const numCPUs = os.cpus().length

program
  .argument('[filepath]', 'Path to file to format')
  .option('-w, --workers <number>', 'Number of worker processes', numCPUs.toString())
  .option('-c, --chunk-size <number>', 'Chunk size for parallel processing', '50')
  .option('--cluster', 'Use cluster instead of worker threads')
  .parse(process.argv)

interface ProcessingStats {
  startTime: number
  endTime?: number
  totalStreams: number
  processedStreams: number
  duplicatesRemoved: number
  errorsFixed: number
  filesProcessed: number
}

// Worker thread function for processing streams
async function processStreamChunk(
  streams: Stream[],
  channelsKeyById: Map<string, any>
): Promise<{
  processed: Stream[]
  duplicatesRemoved: number
  errorsFixed: number
}> {
  let duplicatesRemoved = 0
  let errorsFixed = 0
  
  // Normalize URLs
  const normalizedStreams = streams.map(stream => {
    const originalUrl = stream.url
    stream.normalizeURL()
    if (originalUrl !== stream.url) errorsFixed++
    return stream
  })
  
  // Remove duplicates within chunk
  const uniqueStreams = new Map<string, Stream>()
  normalizedStreams.forEach(stream => {
    if (stream.url && !uniqueStreams.has(stream.url)) {
      uniqueStreams.set(stream.url, stream)
    } else if (stream.url) {
      duplicatesRemoved++
    }
  })
  
  // Fix wrong IDs
  const processed = Array.from(uniqueStreams.values()).map((stream: Stream) => {
    if (!stream.channel || channelsKeyById && !channelsKeyById.has(stream.channel.id)) {
      if (stream.id) errorsFixed++
      stream.id = ''
    }
    return stream
  })
  
  return { processed, duplicatesRemoved, errorsFixed }
}

// Cluster worker process
async function clusterWorker() {
  process.on('message', async (message: {
    type: string
    streams: any[]
    channelsKeyById: any
    workerId: number
  }) => {
    if (message.type === 'PROCESS_CHUNK') {
      try {
        const startTime = performance.now()
        const result = await processStreamChunk(
          message.streams.map(s => Stream.create(s)),
          new Map(Object.entries(message.channelsKeyById))
        )
        const endTime = performance.now()
        
        process.send!({
          type: 'CHUNK_COMPLETE',
          workerId: message.workerId,
          result,
          processingTime: endTime - startTime
        })
      } catch (error) {
        process.send!({
          type: 'CHUNK_ERROR',
          workerId: message.workerId,
          error: error instanceof Error ? error.message : 'Unknown error'
        })
      }
    }
  })
}

// Main processing function
async function main() {
  const options = program.opts()
  const logger = new Logger()
  const stats: ProcessingStats = {
    startTime: performance.now(),
    totalStreams: 0,
    processedStreams: 0,
    duplicatesRemoved: 0,
    errorsFixed: 0,
    filesProcessed: 0
  }

  logger.info(chalk.blue('🚀 Starting enhanced parallel playlist formatting...'))
  
  // Load data
  logger.info('📊 Loading data from API...')
  const processor = new DataProcessor()
  const dataStorage = new Storage(DATA_DIR)
  const loader = new DataLoader({ storage: dataStorage })
  const data: DataLoaderData = await loader.load()
  const { channelsKeyById, feedsGroupedByChannelId }: DataProcessorData = processor.process(data)

  // Load streams
  logger.info('📺 Loading streams...')
  const streamsStorage = new Storage(STREAMS_DIR)
  const parser = new PlaylistParser({
    storage: streamsStorage,
    channelsKeyById,
    feedsGroupedByChannelId
  })
  
  const files = program.args.length ? program.args : await streamsStorage.list('**/*.m3u')
  let streams = await parser.parse(files)
  stats.totalStreams = streams.count()
  
  logger.info(`📈 Found ${chalk.green(stats.totalStreams)} streams in ${chalk.green(files.length)} files`)
  logger.info(`⚙️  Using ${chalk.yellow(options.workers)} workers with chunk size ${chalk.yellow(options.chunkSize)}`)

  if (options.cluster && cluster.isPrimary) {
    // Cluster-based processing
    await processWithCluster(streams, channelsKeyById, options, logger, stats)
  } else if (!options.cluster && isMainThread) {
    // Worker threads-based processing
    await processWithWorkerThreads(streams, channelsKeyById, options, logger, stats)
  } else if (options.cluster) {
    // This is a cluster worker
    await clusterWorker()
    return
  }

  // Save results
  logger.info('💾 Saving formatted playlists...')
  const groupedStreams = streams.groupBy((stream: Stream) => stream.getFilepath())
  
  const saveLimit = pLimit(10) // Limit concurrent file writes
  const savePromises = Array.from(groupedStreams.keys()).map(filepath => 
    saveLimit(async () => {
      const fileStreams = groupedStreams.get(filepath) || []
      if (!fileStreams.length) return

      const playlist = new Playlist(fileStreams, { public: false })
      await streamsStorage.save(filepath, playlist.toString())
      stats.filesProcessed++
    })
  )
  
  await Promise.all(savePromises)
  
  stats.endTime = performance.now()
  const totalTime = (stats.endTime - stats.startTime) / 1000
  
  // Print final statistics
  console.log('\n' + chalk.green('✅ Processing completed!'))
  console.log(chalk.cyan('📊 Final Statistics:'))
  console.log(`   • Total streams: ${chalk.green(stats.totalStreams.toLocaleString())}`)
  console.log(`   • Processed streams: ${chalk.green(stats.processedStreams.toLocaleString())}`)
  console.log(`   • Duplicates removed: ${chalk.yellow(stats.duplicatesRemoved.toLocaleString())}`)
  console.log(`   • Errors fixed: ${chalk.yellow(stats.errorsFixed.toLocaleString())}`)
  console.log(`   • Files processed: ${chalk.green(stats.filesProcessed)}`)
  console.log(`   • Total time: ${chalk.blue(totalTime.toFixed(2))}s`)
  console.log(`   • Processing rate: ${chalk.magenta((stats.totalStreams / totalTime).toFixed(0))} streams/sec`)
}

async function processWithWorkerThreads(
  streams: Collection<Stream>,
  channelsKeyById: Map<string, any>,
  options: any,
  logger: Logger,
  stats: ProcessingStats
) {
  const chunkSize = parseInt(options.chunkSize)
  const numWorkers = parseInt(options.workers)
  
  logger.info(`🧵 Using ${numWorkers} worker threads for processing`)
  
  // Split streams into chunks
  const streamArray = streams.toArray()
  const chunks: Stream[][] = []
  
  for (let i = 0; i < streamArray.length; i += chunkSize) {
    chunks.push(streamArray.slice(i, i + chunkSize))
  }
  
  logger.info(`📦 Split into ${chunks.length} chunks of ~${chunkSize} streams each`)
  
  // Process chunks with worker threads
  const limit = pLimit(numWorkers)
  const processedChunks: Stream[][] = []
  
  const promises = chunks.map((chunk, index) =>
    limit(async () => {
      return new Promise<Stream[]>((resolve, reject) => {
        const worker = new Worker(__filename, {
          workerData: {
            isWorker: true,
            streams: chunk.map(s => s.toObject()),
            channelsKeyById: Object.fromEntries(channelsKeyById),
            chunkIndex: index
          }
        })
        
        worker.on('message', (result) => {
          stats.processedStreams += result.processed.length
          stats.duplicatesRemoved += result.duplicatesRemoved
          stats.errorsFixed += result.errorsFixed
          
          const processedStreams = result.processed.map((s: any) => Stream.create(s))
          resolve(processedStreams)
        })
        
        worker.on('error', reject)
        worker.on('exit', (code) => {
          if (code !== 0) {
            reject(new Error(`Worker stopped with exit code ${code}`))
          }
        })
      })
    })
  )
  
  const results = await Promise.all(promises)
  
  // Flatten results and sort
  const allProcessedStreams = results.flat()
  
  // Global deduplication
  const globalUnique = new Map<string, Stream>()
  allProcessedStreams.forEach(stream => {
    if (stream.url && !globalUnique.has(stream.url)) {
      globalUnique.set(stream.url, stream)
    } else if (stream.url) {
      stats.duplicatesRemoved++
    }
  })
  
  // Sort streams
  const sortedStreams = Array.from(globalUnique.values()).sort((a, b) => {
    // Sort by name, then resolution desc, then label, then URL
    const nameCompare = a.name.localeCompare(b.name)
    if (nameCompare !== 0) return nameCompare
    
    const resA = a.getVerticalResolution()
    const resB = b.getVerticalResolution()
    if (resA !== resB) return resB - resA
    
    const labelCompare = a.getLabel().localeCompare(b.getLabel())
    if (labelCompare !== 0) return labelCompare
    
    return a.url.localeCompare(b.url)
  })
  
  // Update the streams collection
  streams.clear()
  sortedStreams.forEach(stream => streams.add(stream))
}

async function processWithCluster(
  streams: Collection<Stream>,
  channelsKeyById: Map<string, any>,
  options: any,
  logger: Logger,
  stats: ProcessingStats
) {
  const chunkSize = parseInt(options.chunkSize)
  const numWorkers = parseInt(options.workers)
  
  logger.info(`🏭 Using ${numWorkers} cluster workers for processing`)
  
  // Split streams into chunks
  const streamArray = streams.toArray()
  const chunks: Stream[][] = []
  
  for (let i = 0; i < streamArray.length; i += chunkSize) {
    chunks.push(streamArray.slice(i, i + chunkSize))
  }
  
  // Create worker processes
  const workers: cluster.Worker[] = []
  const results: any[] = []
  
  return new Promise<void>((resolve, reject) => {
    let completedChunks = 0
    let chunkIndex = 0
    
    // Create workers
    for (let i = 0; i < numWorkers; i++) {
      const worker = cluster.fork()
      workers.push(worker)
      
      worker.on('message', (message) => {
        if (message.type === 'CHUNK_COMPLETE') {
          results[message.workerId] = message.result
          stats.processedStreams += message.result.processed.length
          stats.duplicatesRemoved += message.result.duplicatesRemoved
          stats.errorsFixed += message.result.errorsFixed
          
          completedChunks++
          
          if (completedChunks === chunks.length) {
            // All chunks completed
            workers.forEach(w => w.kill())
            
            // Process results similar to worker threads
            const allProcessedStreams = results.flatMap(r => 
              r.processed.map((s: any) => Stream.create(s))
            )
            
            // Update streams collection with sorted, deduplicated results
            const globalUnique = new Map<string, Stream>()
            allProcessedStreams.forEach(stream => {
              if (stream.url && !globalUnique.has(stream.url)) {
                globalUnique.set(stream.url, stream)
              }
            })
            
            streams.clear()
            Array.from(globalUnique.values())
              .sort((a, b) => a.name.localeCompare(b.name))
              .forEach(stream => streams.add(stream))
            
            resolve()
          } else if (chunkIndex < chunks.length) {
            // Send next chunk to worker
            worker.send({
              type: 'PROCESS_CHUNK',
              streams: chunks[chunkIndex].map(s => s.toObject()),
              channelsKeyById: Object.fromEntries(channelsKeyById),
              workerId: chunkIndex
            })
            chunkIndex++
          }
        }
        
        if (message.type === 'CHUNK_ERROR') {
          reject(new Error(`Worker ${message.workerId} error: ${message.error}`))
        }
      })
      
      // Send initial chunk to each worker
      if (chunkIndex < chunks.length) {
        worker.send({
          type: 'PROCESS_CHUNK',
          streams: chunks[chunkIndex].map(s => s.toObject()),
          channelsKeyById: Object.fromEntries(channelsKeyById),
          workerId: chunkIndex
        })
        chunkIndex++
      }
    }
  })
}

// Handle worker thread execution
if (!isMainThread && workerData?.isWorker) {
  (async () => {
    try {
      const result = await processStreamChunk(
        workerData.streams.map((s: any) => Stream.create(s)),
        new Map(Object.entries(workerData.channelsKeyById))
      )
      parentPort?.postMessage(result)
    } catch (error) {
      parentPort?.postMessage({ error: error instanceof Error ? error.message : 'Unknown error' })
    }
  })()
} else if (cluster.isWorker) {
  clusterWorker()
} else {
  main()
}