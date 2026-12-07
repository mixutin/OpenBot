/** zod schemas shared by several route modules. */
import { z } from "zod";

export const nameSchema = z
  .string({ error: "Enter your name." })
  .trim()
  .min(1, "Enter your name.")
  .max(80, "Names can be up to 80 characters.");

export const emailSchema = z
  .string({ error: "Enter your email address." })
  .trim()
  .toLowerCase()
  .pipe(z.email("Enter a valid email address, like ana@example.com."));

export const passwordSchema = z
  .string({ error: "Choose a password." })
  .min(8, "Use at least 8 characters for your password.")
  .max(200, "Passwords can be up to 200 characters.");

export const memberRefSchema = z.object({
  type: z.enum(["user", "agent"], { error: 'Member type must be "user" or "agent".' }),
  id: z.string().min(1).max(64),
});

export const idParam = z.object({ id: z.string().min(1).max(128) });
