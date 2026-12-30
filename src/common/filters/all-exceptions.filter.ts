import {
  ArgumentsHost,
  Catch,
  ExceptionFilter,
  HttpException,
  HttpStatus,
} from '@nestjs/common';
import { AbstractHttpAdapter, HttpAdapterHost } from '@nestjs/core';
import { WsException } from '@nestjs/websockets';
import {
  ModuleFileLogger,
  resolveModuleFromRequest,
  sanitizeSingleLine,
  sanitizeUrlForLog,
} from '../logger/module-file-logger';

interface HttpLikeError {
  statusCode: number;
  message: string;
}

function isHttpError(err: unknown): err is HttpLikeError {
  return (
    typeof err === 'object' &&
    err !== null &&
    typeof (err as any).statusCode === 'number' &&
    (err as any).statusCode >= 400 &&
    (err as any).statusCode < 600 &&
    typeof (err as any).message === 'string'
  );
}

@Catch()
export class AllExceptionsFilter implements ExceptionFilter {
  constructor(
    private readonly httpAdapterHost: HttpAdapterHost,
    private readonly fileLogger: ModuleFileLogger,
  ) {}

  catch(exception: unknown, host: ArgumentsHost): void {
    const hostType = host.getType();

    if (hostType === 'ws') {
      this.handleWsException(exception, host);
      return;
    }

    if (hostType !== 'http') {
      this.fileLogger.logErrorToTerminalAndFile({
        level: 'ERROR',
        context: 'System',
        moduleName: 'system',
        messages: [`Unhandled ${hostType} exception`, exception],
        stack: exception instanceof Error ? exception.stack : undefined,
      });
      return;
    }

    const { httpAdapter } = this.httpAdapterHost;
    const ctx = host.switchToHttp();
    const request = ctx.getRequest();
    const response = ctx.getResponse();

    const method = sanitizeSingleLine(request?.method || 'UNKNOWN');
    const rawUrl = request?.originalUrl || request?.url || '';
    const safeUrl = sanitizeUrlForLog(rawUrl);
    const moduleName = resolveModuleFromRequest(undefined, rawUrl);
    const userId = request?.user?.id ?? request?.user?.userId ?? undefined;

    if (exception instanceof HttpException) {
      const status = exception.getStatus();
      const responseBody = exception.getResponse();

      if (status >= HttpStatus.INTERNAL_SERVER_ERROR) {
        this.fileLogger.logErrorToTerminalAndFile({
          level: 'ERROR',
          context: moduleName,
          moduleName,
          messages: [`HTTP ${status} ${method} ${safeUrl}`, exception],
          stack: exception.stack,
          metadata: {
            method,
            url: safeUrl,
            statusCode: status,
            userId,
          },
        });
      }

      const normalizedBody =
        typeof responseBody === 'string'
          ? { statusCode: status, message: responseBody }
          : responseBody;

      this.replySafely(httpAdapter, response, normalizedBody, status);
      return;
    }

    // Preserve Express/body-parser http-errors (e.g. 400 malformed JSON, 413 payload too large)
    if (isHttpError(exception)) {
      const status = exception.statusCode;
      if (status >= HttpStatus.INTERNAL_SERVER_ERROR) {
        this.fileLogger.logErrorToTerminalAndFile({
          level: 'ERROR',
          context: moduleName,
          moduleName,
          messages: [`HTTP ${status} ${method} ${safeUrl}`, exception],
          stack: exception instanceof Error ? exception.stack : undefined,
          metadata: {
            method,
            url: safeUrl,
            statusCode: status,
            userId,
          },
        });
      }

      this.replySafely(
        httpAdapter,
        response,
        {
          statusCode: status,
          message: exception.message,
        },
        status,
      );
      return;
    }

    // Non-HttpException (unexpected runtime error / Prisma error / TypeError / etc.)
    const status = HttpStatus.INTERNAL_SERVER_ERROR;
    this.fileLogger.logErrorToTerminalAndFile({
      level: 'ERROR',
      context: moduleName,
      moduleName,
      messages: [`Unhandled HTTP ${status} ${method} ${safeUrl}`, exception],
      stack: exception instanceof Error ? exception.stack : undefined,
      metadata: {
        method,
        url: safeUrl,
        statusCode: status,
        userId,
      },
    });

    this.replySafely(
      httpAdapter,
      response,
      {
        statusCode: status,
        message: 'Internal server error',
      },
      status,
    );
  }

  private handleWsException(exception: unknown, host: ArgumentsHost): void {
    const client = host.switchToWs().getClient();
    const emitException = (payload: Record<string, unknown>) => {
      if (client && typeof client.emit === 'function') {
        client.emit('exception', payload);
      }
    };

    if (exception instanceof WsException) {
      const err = exception.getError();
      const payload =
        typeof err === 'object' && err !== null
          ? (err as Record<string, unknown>)
          : { status: 'error', message: String(err) };
      emitException(payload);
      return;
    }

    this.fileLogger.logErrorToTerminalAndFile({
      level: 'ERROR',
      context: 'WebSocket',
      moduleName: 'matches',
      messages: ['Unhandled WebSocket exception', exception],
      stack: exception instanceof Error ? exception.stack : undefined,
    });
    emitException({
      status: 'error',
      message: 'Internal server error',
    });
  }

  private replySafely(
    httpAdapter: AbstractHttpAdapter,
    response: unknown,
    body: unknown,
    status: number,
  ): void {
    if (!httpAdapter.isHeadersSent(response)) {
      httpAdapter.reply(response, body, status);
    } else {
      httpAdapter.end(response);
    }
  }
}
