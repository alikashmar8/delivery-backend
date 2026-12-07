import { ConfigService } from '@nestjs/config';
import { NestFactory } from '@nestjs/core';
import type { NestExpressApplication } from '@nestjs/platform-express';
import { SwaggerModule } from '@nestjs/swagger';
import helmet from 'helmet';
import { Logger } from 'nestjs-pino';
import { AppModule } from './app.module';
import { LiveLocationGateway } from './modules/deliveries/live-location.gateway';
import { AllExceptionsFilter } from './common/filters/all-exceptions.filter';
import { createOpenApiDocument } from './common/openapi';
import { appValidationPipe } from './common/pipes/validation.pipe';

async function bootstrap() {
  const app = await NestFactory.create<NestExpressApplication>(AppModule, {
    bufferLogs: true,
  });

  const config = app.get(ConfigService);
  const logger = app.get(Logger);

  app.useLogger(logger);
  // Behind Caddy, req.ip must be the client, not the proxy, for per-IP tracking limits and audit.
  const trustProxy = config.get<number>('app.trustProxy');
  if (trustProxy) app.set('trust proxy', trustProxy);
  app.use(helmet());
  app.useGlobalFilters(new AllExceptionsFilter());
  app.useGlobalPipes(appValidationPipe);
  app.enableShutdownHooks();

  const port = config.get<number>('app.port') ?? 3000;
  const host = config.get<string>('app.host') ?? '127.0.0.1';
  const corsOrigins = config.get<string[]>('app.corsOrigins') ?? [];
  if (corsOrigins.length > 0) {
    app.enableCors({
      origin: corsOrigins,
      credentials: false,
      methods: ['GET', 'HEAD', 'POST', 'PATCH', 'DELETE', 'OPTIONS'],
      allowedHeaders: [
        'Authorization',
        'Content-Type',
        'Idempotency-Key',
        'X-Request-ID',
      ],
      exposedHeaders: ['X-Request-ID'],
      maxAge: 86_400,
    });
  }

  const document = createOpenApiDocument(app);
  SwaggerModule.setup('docs', app, document, {
    customSiteTitle: 'Delivery Platform API',
    swaggerOptions: {
      persistAuthorization: true,
      docExpansion: 'none',
      filter: true,
      tagsSorter: 'alpha',
    },
  });

  app.get(LiveLocationGateway).attach(app.getHttpServer());
  await app.listen(port, host);
  logger.log(`Application listening on ${host}:${port}`);
  logger.log(`API documentation available at http://${host}:${port}/docs`);
}

bootstrap();
