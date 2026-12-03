import { Controller, Get } from '@nestjs/common';
import { Db } from './db/db.service';
import { Public } from './auth/auth.context';

@Controller('health')
export class HealthController {
  constructor(private readonly db: Db) {}

  @Public() @Get()
  async health() {
    await this.db.tx(null, q => q.one('SELECT 1'));
    return { status: 'ok', time: new Date().toISOString() };
  }
}
