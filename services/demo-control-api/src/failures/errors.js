'use strict'

/**
 * Error carrying the HTTP status the failures API should answer with
 * (404 unknown failure, 409 conflict, 422 invalid params / unavailable,
 * 502 every step-0 target unreachable). `details` is merged into the body.
 */
class FailureError extends Error {
  constructor (statusCode, message, details = {}) {
    super(message)
    this.name = 'FailureError'
    this.statusCode = statusCode
    this.details = details
  }
}

module.exports = { FailureError }
