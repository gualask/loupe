import { z } from 'zod';

/** JSON, events and stored drafts use the same positive, safe version numbers. */
export const versionNumberSchema = z.int().positive();
export const decimalInteger = z
    .string()
    .regex(/^(0|[1-9]\d*)$/)
    .transform(Number);
export const versionTextSchema = decimalInteger.pipe(versionNumberSchema);

/** Earlier versions can be deleted. Only the current number determines the next one. */
export const nextVersionNumber = (current: number) => current + 1;
