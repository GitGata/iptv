import { Logger } from '@freearhey/core'
import { StreamValidationCache, generalCache } from '../../utils/cache'
import { program } from 'commander'
import chalk from 'chalk'
import fs from 'fs/promises'
import path from 'path'

program
  .option('--type <type>', 'Cache type to clear (stream|general|all)', 'all')
  .option('--force', 'Force clear without confirmation')
  .option('--stats', 'Show cache statistics before clearing')
  .parse(process.argv)

async function main() {
  const options = program.opts()
  const logger = new Logger()

  logger.info(chalk.blue('🧹 Cache Management Utility'))

  // Initialize cache instances
  const streamCache = new StreamValidationCache()
  
  // Show stats if requested
  if (options.stats) {
    logger.info('\n📊 Current Cache Statistics:')
    
    try {
      const streamStats = await streamCache.getStats()
      const generalStats = await generalCache.getStats()
      
      console.log(chalk.cyan('Stream Cache:'))
      console.log(`  • Memory size: ${streamStats.memorySize}`)
      console.log(`  • File cache size: ${streamStats.fileCacheSize || 0}`)
      console.log(`  • Redis connected: ${streamStats.redisConnected}`)
      
      console.log(chalk.cyan('\nGeneral Cache:'))
      console.log(`  • Memory size: ${generalStats.memorySize}`)
      console.log(`  • Redis connected: ${generalStats.redisConnected}`)
      
      // Calculate disk usage
      const cacheDir = './temp/cache'
      try {
        const stats = await fs.stat(cacheDir)
        if (stats.isDirectory()) {
          const size = await getDirSize(cacheDir)
          console.log(chalk.cyan('\nDisk Usage:'))
          console.log(`  • Cache directory: ${formatBytes(size)}`)
        }
      } catch (error) {
        // Directory doesn't exist
      }
      
    } catch (error) {
      logger.error('Failed to get cache stats:', error)
    }
  }

  // Confirmation for clearing
  if (!options.force) {
    console.log(chalk.yellow(`\n⚠️  This will clear ${options.type} cache. Continue? (y/N)`))
    
    // For background agent, we'll proceed without confirmation
    if (process.env.NODE_ENV !== 'background') {
      process.exit(0) // Exit for now in background mode
    }
  }

  // Clear caches based on type
  try {
    switch (options.type) {
      case 'stream':
        logger.info('🧹 Clearing stream cache...')
        await streamCache.clear()
        logger.info(chalk.green('✅ Stream cache cleared'))
        break
        
      case 'general':
        logger.info('🧹 Clearing general cache...')
        await generalCache.clear()
        logger.info(chalk.green('✅ General cache cleared'))
        break
        
      case 'all':
        logger.info('🧹 Clearing all caches...')
        await Promise.all([
          streamCache.clear(),
          generalCache.clear()
        ])
        
        // Clear temp directories
        const tempDirs = ['./temp/cache', './temp/logs', './temp/data']
        for (const dir of tempDirs) {
          try {
            await fs.rm(dir, { recursive: true, force: true })
            logger.info(`🗑️  Removed ${dir}`)
          } catch (error) {
            // Directory might not exist
          }
        }
        
        logger.info(chalk.green('✅ All caches cleared'))
        break
        
      default:
        logger.error(chalk.red('❌ Invalid cache type. Use: stream, general, or all'))
        process.exit(1)
    }
    
    // Close cache connections
    await streamCache.close()
    await generalCache.close()
    
    logger.info(chalk.green('\n🎉 Cache clearing completed successfully!'))
    
  } catch (error) {
    logger.error(chalk.red('❌ Failed to clear cache:'), error)
    process.exit(1)
  }
}

async function getDirSize(dirPath: string): Promise<number> {
  let size = 0
  
  try {
    const files = await fs.readdir(dirPath)
    
    for (const file of files) {
      const filePath = path.join(dirPath, file)
      const stats = await fs.stat(filePath)
      
      if (stats.isDirectory()) {
        size += await getDirSize(filePath)
      } else {
        size += stats.size
      }
    }
  } catch (error) {
    // Directory doesn't exist or is inaccessible
  }
  
  return size
}

function formatBytes(bytes: number): string {
  const sizes = ['B', 'KB', 'MB', 'GB']
  if (bytes === 0) return '0 B'
  
  const i = Math.floor(Math.log(bytes) / Math.log(1024))
  return `${(bytes / Math.pow(1024, i)).toFixed(1)} ${sizes[i]}`
}

main().catch(error => {
  console.error(chalk.red('❌ Cache management failed:'), error)
  process.exit(1)
})