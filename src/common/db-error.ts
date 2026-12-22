import { InternalServerErrorException, Logger } from '@nestjs/common';

const logger = new Logger('Database');

/**
 * Logs the real database error and returns a generic 500, so Postgres or
 * PostgREST details never reach the client.
 */
export function dbError(
  error: { message?: string } | null | undefined,
  action = 'Database request',
): InternalServerErrorException {
  logger.error(`${action} failed: ${error?.message ?? 'unknown error'}`);
  return new InternalServerErrorException(
    'Unable to complete the request right now. Please try again.',
  );
}
