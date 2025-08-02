import { LRUCache } from 'lru-cache'
import Redis from 'ioredis'
import { createHash } from 'crypto'
import fs from 'fs/promises'
import path from 'path'

export interface CacheConfig {
  type: 'memory' | 'redis' | 'file'
  maxSize?: number
  ttl?: number // Time to live in milliseconds
  redisUrl?: string
  fileDir?: string
}

export interface CacheItem<T = any> {
  data: T
  timestamp: number
  ttl: number
  hash: string
}

export class AdvancedCache<T = any> {
  private memoryCache: LRUCache<string, CacheItem<T>>
  private redisClient?: Redis
  private config: CacheConfig
  private fileDir?: string

  constructor(config: CacheConfig = { type: 'memory' }) {
    this.config = {
      maxSize: 1000,
      ttl: 3600000, // 1 hour default
      ...config
    }

    // Initialize memory cache
    this.memoryCache = new LRUCache({
      max: this.config.maxSize!,
      ttl: this.config.ttl
    })

    // Initialize Redis if configured
    if (this.config.type === 'redis' && this.config.redisUrl) {
      this.redisClient = new Redis(this.config.redisUrl, {
        retryDelayOnFailover: 100,
        enableReadyCheck: false,
        maxRetriesPerRequest: null
      })
    }

    // Initialize file cache directory
    if (this.config.type === 'file') {
      this.fileDir = this.config.fileDir || './temp/cache'
      this.ensureCacheDir()
    }
  }

  private async ensureCacheDir(): Promise<void> {
    if (this.fileDir) {
      try {
        await fs.mkdir(this.fileDir, { recursive: true })
      } catch (error) {
        console.warn('Failed to create cache directory:', error)
      }
    }
  }

  private generateHash(key: string, data: T): string {
    return createHash('sha256')
      .update(`${key}:${JSON.stringify(data)}`)
      .digest('hex')
      .substring(0, 16)
  }

  private createCacheItem(data: T, key: string): CacheItem<T> {
    return {
      data,
      timestamp: Date.now(),
      ttl: this.config.ttl!,
      hash: this.generateHash(key, data)
    }
  }

  private isExpired(item: CacheItem<T>): boolean {
    return Date.now() - item.timestamp > item.ttl
  }

  async get(key: string): Promise<T | null> {
    try {
      // Try memory cache first
      const memoryItem = this.memoryCache.get(key)
      if (memoryItem && !this.isExpired(memoryItem)) {
        return memoryItem.data
      }

      // Try Redis cache
      if (this.redisClient) {
        const redisData = await this.redisClient.get(key)
        if (redisData) {
          const item: CacheItem<T> = JSON.parse(redisData)
          if (!this.isExpired(item)) {
            // Update memory cache
            this.memoryCache.set(key, item)
            return item.data
          }
          // Remove expired item
          await this.redisClient.del(key)
        }
      }

      // Try file cache
      if (this.fileDir) {
        const filePath = path.join(this.fileDir, `${key}.json`)
        try {
          const fileData = await fs.readFile(filePath, 'utf-8')
          const item: CacheItem<T> = JSON.parse(fileData)
          if (!this.isExpired(item)) {
            // Update memory cache
            this.memoryCache.set(key, item)
            return item.data
          }
          // Remove expired file
          await fs.unlink(filePath)
        } catch (error) {
          // File doesn't exist or is corrupted
        }
      }

      return null
    } catch (error) {
      console.warn(`Cache get error for key ${key}:`, error)
      return null
    }
  }

  async set(key: string, data: T, customTtl?: number): Promise<void> {
    const item = this.createCacheItem(data, key)
    if (customTtl) {
      item.ttl = customTtl
    }

    try {
      // Set in memory cache
      this.memoryCache.set(key, item)

      // Set in Redis if available
      if (this.redisClient) {
        await this.redisClient.setex(
          key,
          Math.floor(item.ttl / 1000),
          JSON.stringify(item)
        )
      }

      // Set in file cache if configured
      if (this.fileDir) {
        const filePath = path.join(this.fileDir, `${key}.json`)
        await fs.writeFile(filePath, JSON.stringify(item), 'utf-8')
      }
    } catch (error) {
      console.warn(`Cache set error for key ${key}:`, error)
    }
  }

  async delete(key: string): Promise<void> {
    try {
      // Delete from memory
      this.memoryCache.delete(key)

      // Delete from Redis
      if (this.redisClient) {
        await this.redisClient.del(key)
      }

      // Delete from file
      if (this.fileDir) {
        const filePath = path.join(this.fileDir, `${key}.json`)
        try {
          await fs.unlink(filePath)
        } catch (error) {
          // File might not exist
        }
      }
    } catch (error) {
      console.warn(`Cache delete error for key ${key}:`, error)
    }
  }

  async clear(): Promise<void> {
    try {
      // Clear memory cache
      this.memoryCache.clear()

      // Clear Redis
      if (this.redisClient) {
        await this.redisClient.flushdb()
      }

      // Clear file cache
      if (this.fileDir) {
        try {
          const files = await fs.readdir(this.fileDir)
          await Promise.all(
            files
              .filter(file => file.endsWith('.json'))
              .map(file => fs.unlink(path.join(this.fileDir!, file)))
          )
        } catch (error) {
          // Directory might not exist
        }
      }
    } catch (error) {
      console.warn('Cache clear error:', error)
    }
  }

  async getStats(): Promise<{
    memorySize: number
    redisConnected: boolean
    fileCacheSize?: number
  }> {
    const stats = {
      memorySize: this.memoryCache.size,
      redisConnected: this.redisClient?.status === 'ready'
    }

    if (this.fileDir) {
      try {
        const files = await fs.readdir(this.fileDir)
        return {
          ...stats,
          fileCacheSize: files.filter(file => file.endsWith('.json')).length
        }
      } catch (error) {
        return { ...stats, fileCacheSize: 0 }
      }
    }

    return stats
  }

  async close(): Promise<void> {
    if (this.redisClient) {
      this.redisClient.disconnect()
    }
  }
}

// Stream validation cache
export class StreamValidationCache extends AdvancedCache<{
  status: 'online' | 'offline' | 'error'
  responseTime: number
  quality: {
    resolution?: string
    bitrate?: number
    codec?: string
  }
  lastCheck: number
  errorMessage?: string
}> {
  constructor(config?: CacheConfig) {
    super({
      type: 'file',
      ttl: 1800000, // 30 minutes for stream validation
      fileDir: './temp/cache/streams',
      ...config
    })
  }

  generateStreamKey(url: string): string {
    return createHash('md5').update(url).digest('hex')
  }

  async cacheStreamResult(
    url: string,
    result: {
      status: 'online' | 'offline' | 'error'
      responseTime: number
      quality?: {
        resolution?: string
        bitrate?: number
        codec?: string
      }
      errorMessage?: string
    }
  ): Promise<void> {
    const key = this.generateStreamKey(url)
    await this.set(key, {
      ...result,
      quality: result.quality || {},
      lastCheck: Date.now()
    })
  }

  async getStreamResult(url: string) {
    const key = this.generateStreamKey(url)
    return await this.get(key)
  }
}

// Global cache instances
export const streamCache = new StreamValidationCache()
export const generalCache = new AdvancedCache({
  type: 'memory',
  maxSize: 5000,
  ttl: 3600000 // 1 hour
})