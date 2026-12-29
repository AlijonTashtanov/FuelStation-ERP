import { SetMetadata } from '@nestjs/common';

export const PERMISSIONS_KEY = 'permissions';

/**
 * Permission codes are formatted as `<resource>.<action>`.
 * Action ∈ { read, write, delete }
 * Examples: `users.write`, `sales.read`, `clients.delete`
 */
export const RequirePermissions = (...perms: string[]) =>
  SetMetadata(PERMISSIONS_KEY, perms);
