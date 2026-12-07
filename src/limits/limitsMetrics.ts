import { Counter, type Registry } from 'prom-client';
import { inject, injectable } from 'tsyringe';
import { SERVICES } from '@common/constants';

type RejectionReason = 'ip_rate' | 'concurrency' | 'budget' | 'question_size';

/** What the limits turned away, by reason. Labels never carry client addresses or text. */
@injectable()
class LimitsMetrics {
  public readonly rejections: Counter<'reason'>;

  public constructor(@inject(SERVICES.METRICS) registry: Registry) {
    this.rejections = new Counter({
      name: 'azimuth_limit_rejections_total',
      help: 'Requests turned away before answering, by reason (ip_rate, concurrency, budget, question_size)',
      labelNames: ['reason'],
      registers: [registry],
    });
  }

  public reject(reason: RejectionReason): void {
    this.rejections.inc({ reason });
  }
}

export { LimitsMetrics };
export type { RejectionReason };
