import { Module } from '@nestjs/common';
import { JwtModule } from '@nestjs/jwt';
import { AuthCookieService } from './auth-cookie.service.js';
import { AuthController } from './auth.controller.js';
import { AuthService } from './auth.service.js';

@Module({
  imports: [
    JwtModule.register({
      global: true,
    }),
  ],
  controllers: [AuthController],
  providers: [AuthService, AuthCookieService],
  exports: [AuthService],
})
export class AuthModule {}
