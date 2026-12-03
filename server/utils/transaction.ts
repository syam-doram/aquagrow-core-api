import mongoose from 'mongoose';

/**
 * Execute a callback inside an atomic MongoDB transaction session.
 * Guarantees cleanup (`endSession`) and aborts cleanly if the callback throws.
 */
export async function withTransaction<T>(fn: (session: mongoose.ClientSession) => Promise<T>): Promise<T> {
  const session = await mongoose.startSession();
  try {
    let result: T;
    await session.withTransaction(async () => {
      result = await fn(session);
    }, {
      readConcern: { level: 'majority' },
      writeConcern: { w: 'majority' },
    });
    return result!;
  } finally {
    await session.endSession();
  }
}
