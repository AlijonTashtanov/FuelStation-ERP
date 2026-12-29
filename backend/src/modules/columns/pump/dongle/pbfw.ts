/**
 * The .pbfw firmware image as the edge sees it (protocol v1.6, PROTOCOL-A5 §19; the byte-exact
 * contract is `../azs-erp-firmware-hybrid/boot/f4/core/pbfw.h`): a 64-byte header, the
 * ChaCha20 ciphertext, a 64-byte Ed25519 signature. The edge never verifies or decrypts an
 * image — the release bundle it came in is minisign-verified, and the board checks the
 * signature itself before anything is installed. Here only the header is read: which chip
 * the image is for, which version it carries, how long it is.
 */
/** BCD `0x0011` → "0.11" (as the driver's fwVersionText; repeated here so the driver can import this file). */
export const pbfwVersionText = (bcd: number): string => `${(bcd >>> 8).toString(16)}.${(bcd & 0xff).toString(16).padStart(2, '0')}`;

/** PBFW_BOOT_* — what the boot left in RAM for UPDATE_STATUS (pbfw.h). v1.7 adds the trial:
 *  INSTALLED now means "installed and ON TRIAL (attempt 1)" when the board had an app to back up;
 *  the app confirms itself once USB is configured (STATUS trial 2); three starts without a
 *  confirm → ROLLED_BACK (the previous app is back); BACKUP_DIRTY = the board dropped the staged
 *  image because its backup half was not clean (stage it again); REFUSED_ROLLED_BACK = the staged
 *  version is the one this board rolled back earlier (its app record remembers it) — refused
 *  without a decrypt, the app kept. */
export const BOOT_RESULT = {
  NO_STAGING: 1,
  INSTALLED: 2,
  SAME: 3,
  REFUSED_DOWNGRADE: 4,
  BAD_STAGING: 5,
  FLASH_ERROR_APP_OK: 6,
  TRIAL: 7,
  CONFIRMED: 8,
  ROLLED_BACK: 9,
  BACKUP_DIRTY: 0x0a,
  BAD_BACKUP: 0x0b,
  REFUSED_ROLLED_BACK: 0x0c,
  NO_APP: 0x10,
  FLASH_ERROR: 0x11,
} as const;
export const BOOT_RESULT_NAMES: Record<number, string> = {
  0: 'none',
  1: 'NO_STAGING',
  2: 'INSTALLED',
  3: 'SAME',
  4: 'REFUSED_DOWNGRADE',
  5: 'BAD_STAGING',
  6: 'FLASH_ERROR_APP_OK',
  7: 'TRIAL',
  8: 'CONFIRMED',
  9: 'ROLLED_BACK',
  0x0a: 'BACKUP_DIRTY',
  0x0b: 'BAD_BACKUP',
  0x0c: 'REFUSED_ROLLED_BACK',
  0x10: 'NO_APP',
  0x11: 'FLASH_ERROR',
};
/** The boot gives a new app this many starts to confirm itself (pbfw.h PBFW_TRIAL_MAX). */
export const PBFW_TRIAL_MAX = 3;

export const PBFW_HDR_SIZE = 64;
export const PBFW_SIG_SIZE = 64;
export const PBFW_MAGIC = 0x57464250; // "PBFW"
export const PBFW_HDR_VER = 1;
export const PBFW_FLAG_ALLOW_DOWNGRADE = 1;

/** INFO.board ids of the boards that carry the boot (common/uz_ids.h UZ_BOARD_*). */
export const PBFW_CHIP_NAMES: Record<number, string> = { 2: 'F411', 3: 'F401' };

export interface PbfwHeader {
  chip: number;
  chipName: string;
  fwVersionBcd: number;
  fwVersion: string;
  imageLen: number;
  plainCrc32: number;
  allowDowngrade: boolean;
}

/** Parse and sanity-check a whole .pbfw file. null = not a .pbfw (wrong magic / version /
 *  length). The signature is not checked here (see the module comment). */
export function parsePbfw(buf: Buffer): PbfwHeader | null {
  if (buf.length < PBFW_HDR_SIZE + 4 + PBFW_SIG_SIZE) return null;
  if (buf.readUInt32LE(0) !== PBFW_MAGIC || buf[4] !== PBFW_HDR_VER) return null;
  const imageLen = buf.readUInt32LE(8);
  if (imageLen < 4 || imageLen % 4 !== 0 || buf.length !== PBFW_HDR_SIZE + imageLen + PBFW_SIG_SIZE) return null;
  const chip = buf[5]!;
  const fwVersionBcd = buf.readUInt16LE(6);
  return {
    chip,
    chipName: PBFW_CHIP_NAMES[chip] ?? `chip#${chip}`,
    fwVersionBcd,
    fwVersion: pbfwVersionText(fwVersionBcd),
    imageLen,
    plainCrc32: buf.readUInt32LE(12),
    allowDowngrade: (buf[16]! & PBFW_FLAG_ALLOW_DOWNGRADE) !== 0,
  };
}
