import { z } from 'zod';

// Self-hosted links can use localhost or a bare IP as well as a public domain.
export const webUrlSchema = z.url({ protocol: /^https?$/ });
