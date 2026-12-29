import { CallHandler, ExecutionContext, Injectable, NestInterceptor } from '@nestjs/common';
import { Observable } from 'rxjs';
import { runWithFillial } from '../../modules/fillials/fillial-context';

/**
 * Binds the request's active branch (`req.user.fillialId`, set by jwt.strategy)
 * into an AsyncLocalStorage context for the whole request lifecycle. Downstream
 * code reads it via the fillial-context helpers:
 *  - FillialSubscriber stamps it on every insert (writes go to the acting branch)
 *  - services scope their reads to it (a user only sees their branch's data)
 *
 * Runs after the auth guards (so `req.user` is populated). Non-HTTP contexts
 * (WebSocket) pass through untouched.
 */
@Injectable()
export class FillialContextInterceptor implements NestInterceptor {
  intercept(ctx: ExecutionContext, next: CallHandler): Observable<any> {
    if (ctx.getType() !== 'http') return next.handle();
    const req = ctx.switchToHttp().getRequest();
    const fid: string | null = req?.user?.fillialId ?? null;
    const isSuperAdmin: boolean = req?.user?.isSuperAdmin ?? false;
    return new Observable((subscriber) => {
      runWithFillial(fid, isSuperAdmin, () => {
        next.handle().subscribe({
          next: (v) => subscriber.next(v),
          error: (e) => subscriber.error(e),
          complete: () => subscriber.complete(),
        });
      });
    });
  }
}
