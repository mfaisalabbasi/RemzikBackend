import { ValidationPipe } from '@nestjs/common';
import { NestFactory } from '@nestjs/core';
import { ConfigService } from '@nestjs/config';
import { AppModule } from './app.module';
import cookieParser from 'cookie-parser';
import helmet from 'helmet';
import rateLimit from 'express-rate-limit';

async function bootstrap() {
  console.log('[1/3] Initializing Nest application...');
  const app = await NestFactory.create(AppModule);
  const configService = app.get(ConfigService);
  console.log('[2/3] Nest application created; applying middleware...');

  app.setGlobalPrefix('api');
  app.use(cookieParser());

  // Local setup (kept commented for reference):
  // app.enableCors({
  //   origin: true,
  //   credentials: true,
  //   methods: 'GET,HEAD,PUT,PATCH,POST,DELETE,OPTIONS',
  // });

  const rawOrigins = configService.get<string>('CORS_ALLOWED_ORIGINS') ?? '';
  const allowedOrigins = rawOrigins
    .split(',')
    .map((origin) => origin.trim())
    .filter(Boolean);

  app.enableCors({
    origin: (origin, callback) => {
      if (!origin || allowedOrigins.includes(origin)) {
        callback(null, true);
        return;
      }
      callback(new Error(`Origin not allowed by CORS: ${origin}`), false);
    },
    credentials: true,
    methods: 'GET,HEAD,PUT,PATCH,POST,DELETE,OPTIONS',
  });

  app.useGlobalPipes(
    new ValidationPipe({
      whitelist: true,
      forbidNonWhitelisted: true,
      transform: true,
    }),
  );

  app.use(helmet());
  app.use(
    rateLimit({
      windowMs: 60 * 1000,
      max: 500,
    }),
  );

  app.enableShutdownHooks();

  const port = Number(configService.get<number>('PORT')) || 4000;
  console.log(`[3/3] Binding HTTP server to port ${port}...`);
  await app.listen(port, '0.0.0.0');
  // Local startup log (kept commented for reference):
  // console.log(`🚀 Backend running at http://localhost:${port}`);
  console.log(`Backend running on port ${port}`);
}

void bootstrap();
// ok,
