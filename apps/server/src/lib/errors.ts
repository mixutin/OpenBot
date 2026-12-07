/** HTTP errors with a stable machine-readable code, rendered as { error: { code, message } }. */

export class HttpError extends Error {
  constructor(
    readonly status: number,
    readonly code: string,
    message: string,
  ) {
    super(message);
    this.name = "HttpError";
  }
}

export const badRequest = (message: string, code = "invalid_request") => new HttpError(400, code, message);
export const unauthorized = (message = "Sign in to continue.", code = "unauthorized") => new HttpError(401, code, message);
export const forbidden = (message = "You don't have permission to do that.", code = "forbidden") =>
  new HttpError(403, code, message);
export const notFound = (message = "Not found.", code = "not_found") => new HttpError(404, code, message);
export const conflict = (message: string, code = "conflict") => new HttpError(409, code, message);
export const gone = (message: string, code = "gone") => new HttpError(410, code, message);
export const tooManyRequests = (message: string, code = "rate_limited") => new HttpError(429, code, message);
