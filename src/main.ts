import { HttpAdapterHost, NestFactory } from '@nestjs/core';
import { NestExpressApplication } from '@nestjs/platform-express';
import { AppModule } from './app.module';
import { ValidationPipe, Logger } from '@nestjs/common';
import { DocumentBuilder, SwaggerModule } from '@nestjs/swagger';
import * as fs from 'fs';
import * as path from 'path';
import { TransformInterceptor } from './common/interceptors/transform.interceptor';
import { ModuleFileLogger } from './common/logger/module-file-logger';
import { AllExceptionsFilter } from './common/filters/all-exceptions.filter';

// Ensure BigInt can be serialized to JSON universally
(BigInt.prototype as any).toJSON = function () {
  return this.toString();
};

export function resolveAllowedCorsOrigins(): string[] {
  const raw = (process.env.CORS_ORIGIN || '').trim();
  const developmentOrigins = [
    'http://localhost:5173',
    'http://127.0.0.1:5173',
    'http://localhost:5174',
    'http://127.0.0.1:5174',
    'http://localhost:3000',
    'http://127.0.0.1:3000',
  ];

  if (raw) {
    const configuredOrigins = raw
      .split(',')
      .map((s) => s.trim())
      .filter((s) => s.length > 0 && s !== '*');

    if (configuredOrigins.length > 0) {
      return configuredOrigins;
    }

    if (process.env.NODE_ENV === 'production') {
      throw new Error(
        'CORS_ORIGIN must contain one or more explicit origins in production; wildcard origins are not allowed with credentials.',
      );
    }

    return developmentOrigins;
  }

  return process.env.NODE_ENV === 'production' ? [] : developmentOrigins;
}

const appFileLogger = new ModuleFileLogger();

async function bootstrap() {
  const logger = new Logger('Bootstrap');

  process.on('unhandledRejection', (reason) => {
    appFileLogger.logErrorToTerminalAndFile({
      level: 'ERROR',
      context: 'Process',
      moduleName: 'system',
      messages: ['Unhandled Promise Rejection', reason],
      stack: reason instanceof Error ? reason.stack : undefined,
    });
  });

  // Use uncaughtExceptionMonitor so Node.js still exits cleanly after synchronous log flush
  process.on('uncaughtExceptionMonitor', (error) => {
    appFileLogger.logErrorToTerminalAndFile({
      level: 'FATAL',
      context: 'Process',
      moduleName: 'system',
      messages: ['Uncaught Exception', error],
      stack: error?.stack,
      sync: true,
    });
  });

  const app = await NestFactory.create<NestExpressApplication>(AppModule, {
    logger: appFileLogger,
  });

  app.disable('x-powered-by');
  app.use((_req: any, res: any, next: () => void) => {
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('X-Frame-Options', 'DENY');
    res.setHeader('Referrer-Policy', 'no-referrer');
    res.setHeader('Cross-Origin-Resource-Policy', 'cross-origin');
    if (process.env.NODE_ENV === 'production') {
      res.setHeader('Strict-Transport-Security', 'max-age=31536000; includeSubDomains');
    }
    next();
  });

  // Serve the existing local facepack by default; FACEPACK_DIR can override it.
  const configuredFacepackDir = (process.env.FACEPACK_DIR || '').trim();
  const defaultFacepackDirs =
    process.platform === 'win32' ? ['D:/face pack', './facepack'] : ['./facepack'];
  const isDirectory = (dir: string) =>
    fs.existsSync(dir) && fs.statSync(dir).isDirectory();
  const facepackDir = configuredFacepackDir
    ? path.resolve(configuredFacepackDir)
    : defaultFacepackDirs
        .map((dir) => path.resolve(dir))
        .find(isDirectory) || path.resolve(defaultFacepackDirs[0]);

  if (isDirectory(facepackDir)) {
    app.useStaticAssets(facepackDir, {
      prefix: '/facepack/',
    });
    logger.log(`Serving facepack images from: ${facepackDir}`);
  } else {
    logger.warn(
      `Facepack directory not found at ${facepackDir}; player and staff portraits will use frontend fallbacks. Set FACEPACK_DIR to override the default.`,
    );
  }

  // Enable CORS with explicit allowlist (never wildcard '*' + credentials: true)
  const allowedOrigins = resolveAllowedCorsOrigins();
  logger.log(`CORS allowed origins: ${allowedOrigins.join(', ') || '(none)'}`);
  app.enableCors({
    origin: (origin, callback) => {
      if (!origin || allowedOrigins.includes(origin)) {
        callback(null, true);
      } else {
        callback(null, false);
      }
    },
    methods: 'GET,HEAD,PUT,PATCH,POST,DELETE',
    credentials: true,
  });

  // Global Prefix
  app.setGlobalPrefix('api/v1');

  // Global Filter, Interceptor and Pipes
  const httpAdapterHost = app.get(HttpAdapterHost);
  app.useGlobalFilters(new AllExceptionsFilter(httpAdapterHost, appFileLogger));
  app.useGlobalInterceptors(new TransformInterceptor());
  app.useGlobalPipes(
    new ValidationPipe({
      whitelist: true,
      transform: true,
      forbidNonWhitelisted: false,
    }),
  );

  // Swagger Documentation Setup (disabled in production unless explicitly enabled)
  const enableSwagger =
    process.env.NODE_ENV !== 'production' || process.env.ENABLE_SWAGGER === 'true';
  if (enableSwagger) {
    const config = new DocumentBuilder()
      .setTitle('QKaito Football Champion Manager API')
      .setDescription(
        'Hệ thống API Backend quản lý game bóng đá chuyên sâu: CLB, Đội hình, Cầu thủ, Chiến thuật, Mô phỏng trận đấu (Match Engine), Chuyển nhượng, Mùa giải và Tài chính.',
      )
      .setVersion('1.0')
      .addBearerAuth()
      .build();

    const document = SwaggerModule.createDocument(app, config);
    SwaggerModule.setup('api/docs', app, document, {
      customSiteTitle: 'QKaito Football Champion - API Docs',
    });
  }

  const port = process.env.PORT || 3000;
  await app.listen(port);
  logger.log(`Server is running at: http://localhost:${port}/api/v1`);
  if (enableSwagger) {
    logger.log(`Swagger API Documentation: http://localhost:${port}/api/docs`);
  }
}

bootstrap().catch((error) => {
  appFileLogger.logErrorToTerminalAndFile({
    level: 'FATAL',
    context: 'Bootstrap',
    moduleName: 'system',
    messages: ['Failed to start application', error],
    stack: error instanceof Error ? error.stack : undefined,
    sync: true,
  });
  process.exit(1);
});

