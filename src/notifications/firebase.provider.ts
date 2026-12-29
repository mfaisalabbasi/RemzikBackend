import { Injectable, Logger } from '@nestjs/common';
import {
  initializeApp,
  getApps,
  cert,
  ServiceAccount,
} from 'firebase-admin/app';
import { getMessaging } from 'firebase-admin/messaging';

@Injectable()
export class FirebaseProvider {
  private readonly logger = new Logger(FirebaseProvider.name);
  private initialized = false;

  constructor() {
    this.initializeFirebase();
  }

  private initializeFirebase(): void {
    if (getApps().length) {
      this.initialized = true;
      return;
    }

    try {
      const encodedCredentials = process.env.FIREBASE_SERVICE_ACCOUNT_BASE64;

      if (!encodedCredentials) {
        this.logger.warn(
          'Firebase credentials not configured. Push notifications unavailable.',
        );
        return;
      }

      const decodedCredentials = Buffer.from(
        encodedCredentials,
        'base64',
      ).toString('utf8');

      const serviceAccount = JSON.parse(decodedCredentials);

      if (serviceAccount.private_key) {
        serviceAccount.private_key = serviceAccount.private_key.replace(
          /\\n/g,
          '\n',
        );
      }

      initializeApp({
        credential: cert(serviceAccount as ServiceAccount),
      });

      this.initialized = true;

      this.logger.log('Firebase Admin Initialized Successfully');
    } catch (error) {
      this.logger.error(
        'Firebase Admin Initialization Failed',
        error instanceof Error ? error.stack : String(error),
      );
    }
  }

  getMessaging() {
    if (!this.initialized) {
      throw new Error(
        'Firebase Admin is not initialized. Check Firebase credentials.',
      );
    }

    return getMessaging();
  }

  isInitialized(): boolean {
    return this.initialized;
  }
}
