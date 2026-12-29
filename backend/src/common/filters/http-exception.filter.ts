import {
  ExceptionFilter,
  Catch,
  ArgumentsHost,
  HttpException,
  HttpStatus,
  Logger,
} from '@nestjs/common';
import { Request, Response } from 'express';

@Catch()
export class HttpExceptionFilter implements ExceptionFilter {
  private readonly logger = new Logger(HttpExceptionFilter.name);

  catch(exception: unknown, host: ArgumentsHost) {
    const ctx = host.switchToHttp();
    const res = ctx.getResponse<Response>();
    const req = ctx.getRequest<Request>();

    let status = HttpStatus.INTERNAL_SERVER_ERROR;
    let message: string | string[] = 'Internal server error';
    let code: string | undefined;

    if (exception instanceof HttpException) {
      status = exception.getStatus();
      const r = exception.getResponse();
      if (typeof r === 'string') message = r;
      else if (typeof r === 'object' && r !== null) {
        const body: any = r;
        message = body.message ?? body.error ?? message;
        code = body.code;
      }
    } else if (exception instanceof Error) {
      this.logger.error(
        `${req.method} ${req.originalUrl} → ${exception.message}`,
        exception.stack,
      );
    }

    if (status >= 500 && exception instanceof HttpException) {
      const stack = (exception as Error).stack;
      this.logger.error(
        `${req.method} ${req.originalUrl} → ${status} ${Array.isArray(message) ? message.join(', ') : message}`,
        stack,
      );
    }

    res.status(status).json({
      ok: false,
      status,
      code,
      message,
      path: req.originalUrl,
      timestamp: new Date().toISOString(),
    });
  }
}
