import type { Queue } from 'bullmq';
import { DeliveryStatus } from '../../generated/prisma/enums.js';

/** Statuses a worker may claim for sending. `SCHEDULED` covers delayed jobs that have come due. */
export const CLAIMABLE_STATUSES: readonly DeliveryStatus[] = [
  DeliveryStatus.PENDING,
  DeliveryStatus.SCHEDULED,
  DeliveryStatus.RETRYING,
];

/**
 * Every delivery has one BullMQ job id (`delivery.id`), so an old job must be removed before re-adding.
 * Removal of a locked (active) job fails; that is ignored and BullMQ then drops the duplicate add.
 */
export async function removeDeliveryJob(queue: Queue, deliveryId: string): Promise<boolean> {
  try {
    const job = await queue.getJob(deliveryId);
    if (!job) {
      return false;
    }
    await job.remove();
    return true;
  } catch {
    return false;
  }
}
