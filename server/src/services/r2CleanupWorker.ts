import { Db } from 'mongodb';
import fs from 'node:fs';
import path from 'node:path';
import { deleteR2Object, LOCAL_STORAGE_DIR } from './r2.js';
import { OrderDocument, JobState } from '../types.js';

export class R2CleanupWorker {
  private isRunning = false;
  private intervalId: NodeJS.Timeout | null = null;

  constructor(private db: Db) {}

  public start(intervalMs: number = Number(process.env.CLEANUP_INTERVAL_MS || 15 * 60 * 1000)): void { // Runs every 15m by default
    if (this.isRunning) return;
    this.isRunning = true;
    this.intervalId = setInterval(() => this.runCleanupSweep(), intervalMs);
    // Initial run on boot after 10 seconds
    setTimeout(() => this.runCleanupSweep(), 10000);
  }

  public async runCleanupSweep(): Promise<{ scanned: number; cleaned: number }> {
    const now = new Date();
    let cleanedCount = 0;

    try {
      // 1. Find orders whose retention period has expired and files have not been cleaned up yet
      // Active states ('QUEUED', 'DOWNLOADING', 'PRINT_SUBMITTED', 'MANUAL_REVIEW') are excluded
      // Rule: Never delete a paid order's file before retention ends.
      const excludedStates: JobState[] = ['QUEUED', 'DOWNLOADING', 'PRINT_SUBMITTED', 'MANUAL_REVIEW'];
      const query: any = {
        retentionUntil: { $lte: now },
        status: { $nin: excludedStates },
        'files.0': { $exists: true },
        filesCleanedUp: { $ne: true }
      };

      const expiredOrders = await this.db.collection<OrderDocument & { filesCleanedUp?: boolean }>('orders')
        .find(query)
        .limit(100)
        .toArray();

      for (const order of expiredOrders) {
        // Double check retention protection
        if (order.retentionUntil > now) {
          continue;
        }

        let allFilesDeleted = true;
        for (const file of order.files) {
          if (file.fileKey) {
            const ok = await deleteR2Object(file.fileKey);
            if (!ok) {
              allFilesDeleted = false;
            }
          }
        }

        if (allFilesDeleted) {
          await this.db.collection('orders').updateOne(
            { _id: order._id },
            {
              $set: {
                filesCleanedUp: true,
                updatedAt: new Date()
              },
              $push: {
                auditTrail: {
                  $each: [
                    {
                      actor: 'system',
                      from: order.status,
                      to: order.status,
                      reason: `Retention expired at ${order.retentionUntil.toISOString()}; files deleted from storage`,
                      time: new Date()
                    }
                  ],
                  $slice: -20
                }
              } as any
            }
          );
          cleanedCount++;
        }
      }

      // Purge abandoned chunk upload folders older than 2 hours
      try {
        const chunksRoot = path.join(LOCAL_STORAGE_DIR, '_chunks');
        if (fs.existsSync(chunksRoot)) {
          const dirs = await fs.promises.readdir(chunksRoot, { withFileTypes: true });
          const cutoff = Date.now() - 2 * 60 * 60 * 1000;
          for (const d of dirs) {
            if (!d.isDirectory()) continue;
            const fullDir = path.join(chunksRoot, d.name);
            const st = await fs.promises.stat(fullDir).catch(() => null);
            if (st && st.mtimeMs < cutoff) {
              await fs.promises.rm(fullDir, { recursive: true, force: true }).catch(() => {});
            }
          }
        }
      } catch (_) {}

      return { scanned: expiredOrders.length, cleaned: cleanedCount };
    } catch (err) {
      return { scanned: 0, cleaned: 0 };
    }
  }

  public stop(): void {
    this.isRunning = false;
    if (this.intervalId) {
      clearInterval(this.intervalId);
      this.intervalId = null;
    }
  }
}
