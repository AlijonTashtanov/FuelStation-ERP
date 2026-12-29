import { CanActivate, ForbiddenException, Injectable } from '@nestjs/common';
import { StationPolicyService } from './station-policy.service';

/**
 * Refuses every `/statistics/*` request while the owner's policy hides the
 * Statistics page. The UI already drops the menu entry and the route; this is
 * the server-side truth behind it (same split as PermissionsGuard vs the
 * sidebar), so a hand-typed URL or a direct API call gets the same answer.
 * Applies to every station user, the super-admin included — the owner reads
 * the statistics in the CEO panel. Inert without a policy and on the cloud
 * (StationPolicyService returns the defaults there).
 *
 * The coded message is localised by the terminal (errors.statistics_hidden).
 */
@Injectable()
export class StatisticsHiddenGuard implements CanActivate {
  constructor(private readonly policy: StationPolicyService) {}

  async canActivate(): Promise<boolean> {
    const { hideStatistics } = await this.policy.get();
    if (hideStatistics) throw new ForbiddenException('statistics_hidden');
    return true;
  }
}
