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

  app.enableCors({
    origin: true,
    credentials: true,
    methods: 'GET,HEAD,PUT,PATCH,POST,DELETE,OPTIONS',
  });

  app.use(helmet());
  app.use(
    rateLimit({
      windowMs: 60 * 1000,
      max: 500,
    }),
  );

  const port = Number(configService.get<number>('PORT')) || 4000;
  console.log(`[3/3] Binding HTTP server to port ${port}...`);
  await app.listen(port);
  console.log(`🚀 Backend running at http://localhost:${port}`);
}

void bootstrap();
