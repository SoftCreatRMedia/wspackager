interface ErrorOptions {
  code?: string
  meta?: Record<string, unknown>
  cause?: unknown
}

export class WspackagerError extends Error {
  public readonly code: string
  public readonly meta: Record<string, unknown>

  constructor(message: string, options: ErrorOptions = {}) {
    super(message, { cause: options.cause })

    this.name = this.constructor.name
    this.code = options.code || 'WSPACKAGER_ERROR'
    this.meta = options.meta || {}
  }
}

export class FileAccessError extends WspackagerError {
  constructor(message: string, options: ErrorOptions = {}) {
    super(message, { ...options, code: options.code || 'FILE_ACCESS_ERROR' })
  }
}

export class InvalidXmlError extends WspackagerError {
  constructor(message: string, options: ErrorOptions = {}) {
    super(message, { ...options, code: options.code || 'INVALID_XML' })
  }
}

export class PackageLookupError extends WspackagerError {
  constructor(message: string, options: ErrorOptions = {}) {
    super(message, { ...options, code: options.code || 'PACKAGE_LOOKUP_ERROR' })
  }
}
