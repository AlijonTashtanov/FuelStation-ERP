import { useEffect, useMemo, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { Badge, Box, Button, Card, Dialog, Flex, Grid, Heading, Select, Text, TextField } from '@radix-ui/themes';
import { api } from '@/api/client';
import { useAuthStore } from '@/store/auth';
import { toast } from '@/store/toast';
import { useApiMutation } from '@/hooks/useApiMutation';
import ConfirmDialog from '@/components/ConfirmDialog';
import Pagination, { DEFAULT_LIMIT, LIMIT_OPTIONS } from '@/components/Pagination';
import { useUrlState } from '@/hooks/useUrlState';
import { TelegramQR, TelegramGlyph } from '@/components/TelegramQR';
import { ShieldIcon, PlusIcon, PencilIcon, KeyIcon, TrashIcon, CheckIcon } from '@/components/statIcons';

interface TelegramState {
  available: boolean;
  botConfigured: boolean;
  reason?: 'enc_key' | 'no_token' | 'no_username' | null;
  linked: boolean;
  linkUrl: string | null;
}

interface User {
  id: string;
  username: string;
  fullName: string;
  phone?: string;
  roleId?: string;
  fillialId?: string;
  status: 'active' | 'disabled' | 'locked';
  language?: 'uz' | 'ru';
}

interface Role {
  id: string;
  name: string;
  isSuperAdmin?: boolean;
}

interface Fillial {
  id: string;
  name: string;
}

const MIN_PASS = /^.{5,}$/;

export default function Users() {
  const { t } = useTranslation();
  const hasPerm = useAuthStore((s) => s.hasPerm);
  const me = useAuthStore((s) => s.user);
  const { sp, update } = useUrlState();

  const q = sp.get('q') || '';
  const page = Math.max(1, Number(sp.get('page') || '1'));
  const limit = (() => {
    const n = Number(sp.get('limit'));
    return LIMIT_OPTIONS.includes(n) ? n : DEFAULT_LIMIT;
  })();

  const [dlg, setDlg] = useState(false);
  const [qrOpen, setQrOpen] = useState(false);
  const [resetDlg, setResetDlg] = useState<User | null>(null);
  const [confirm, setConfirm] = useState<User | null>(null);
  const [editId, setEditId] = useState<string | null>(null);
  const [form, setForm] = useState<any>({});
  const [resetPwd, setResetPwd] = useState('');

  const { data, isLoading } = useQuery<{ items: User[]; total: number }>({
    queryKey: ['users', q, page, limit],
    queryFn: () =>
      api
        .get('/users', {
          params: {
            q: q || undefined,
            page,
            limit,
          },
        })
        .then((r) => r.data),
  });
  const { data: roles = [] } = useQuery<Role[]>({
    queryKey: ['roles'],
    queryFn: () => api.get('/roles').then((r) => r.data),
  });
  const { data: fillials = [] } = useQuery<Fillial[]>({
    queryKey: ['fillials'],
    queryFn: () => api.get('/fillials').then((r) => r.data),
  });
  // Which users have linked Telegram 2FA — one batch query feeds the list column.
  // `available` is false when terminal OTP isn't in use, so the column hides.
  const { data: tgLinked } = useQuery<{ available: boolean; linkedUserIds: string[] }>({
    queryKey: ['users', 'telegram-linked'],
    queryFn: () => api.get('/users/telegram/linked').then((r) => r.data),
  });
  const showOtpCol = !!tgLinked?.available;
  const linkedSet = useMemo(() => new Set(tgLinked?.linkedUserIds ?? []), [tgLinked]);

  const createMut = useApiMutation<any, any>({
    mutationFn: (payload) => api.post('/users', payload).then((r) => r.data),
    successTitle: t('common.created'),
    invalidate: [['users']],
    onSuccess: () => {
      setDlg(false);
      setForm({});
    },
  });
  const updateMut = useApiMutation<{ id: string; payload: any }, any>({
    mutationFn: ({ id, payload }) => api.patch(`/users/${id}`, payload).then((r) => r.data),
    successTitle: t('common.updated'),
    invalidate: [['users']],
    onSuccess: () => setDlg(false),
  });
  const deleteMut = useApiMutation<string, any>({
    mutationFn: (id) => api.delete(`/users/${id}`).then((r) => r.data),
    successTitle: t('common.deleted'),
    invalidate: [['users']],
    onSuccess: () => setConfirm(null),
  });
  const resetMut = useApiMutation<{ id: string; newPassword: string }, any>({
    mutationFn: ({ id, newPassword }) => api.post(`/users/${id}/reset-password`, { newPassword }).then((r) => r.data),
    successTitle: t('users.passwordResetOk'),
    invalidate: [['users']],
    onSuccess: () => {
      setResetDlg(null);
      setResetPwd('');
    },
  });

  // ── Telegram 2FA (link state for the user-detail panel) ──
  // Polls every 3s while the dialog is open and the user is not yet linked, so the
  // panel flips to "connected" automatically once they scan the QR (the central
  // bot webhook records the link out-of-band).
  const tgQuery = useQuery<TelegramState>({
    queryKey: ['user-telegram', editId],
    queryFn: () => api.get(`/users/${editId}/telegram`).then((r) => r.data),
    enabled: dlg && !!editId,
    refetchInterval: (q) => (q.state.data && !q.state.data.linked ? 3000 : false),
  });
  const tg = tgQuery.data;
  const tgUnlinkMut = useApiMutation<string, any>({
    mutationFn: (id) => api.delete(`/users/${id}/telegram`).then((r) => r.data),
    successTitle: t('common.done'),
    invalidate: [['user-telegram', editId], ['users', 'telegram-linked']],
  });
  const qc = useQueryClient();
  // When polling detects the scan, close the QR modal, celebrate, and refresh the
  // list column so the new link shows there too.
  useEffect(() => {
    if (qrOpen && tg?.linked) {
      setQrOpen(false);
      toast.success(t('common.success'), t('users.tgConnected'));
      qc.invalidateQueries({ queryKey: ['users', 'telegram-linked'] });
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [qrOpen, tg?.linked]);

  useEffect(() => {
    if (dlg && !editId && !form.roleId && roles.length > 0) {
      setForm((f: any) => ({
        ...f,
        roleId: roles.find((r) => !r.isSuperAdmin)?.id ?? roles[0].id,
      }));
    }
  }, [dlg, editId, roles, form.roleId]);

  // New users always belong to the acting branch (super-admins are pinned to one
  // station now). Default — and lock — the fillial to the current user's branch.
  useEffect(() => {
    if (dlg && !editId && !form.fillialId) {
      setForm((f: any) => ({ ...f, fillialId: me?.fillialId ?? fillials[0]?.id }));
    }
  }, [dlg, editId, fillials, form.fillialId, me?.fillialId]);

  const open = (u?: User) => {
    setEditId(u?.id ?? null);
    setForm(
      u
        ? {
            fullName: u.fullName,
            phone: u.phone ?? '',
            roleId: u.roleId ?? '',
            fillialId: u.fillialId ?? '',
            status: u.status,
          }
        : {
            username: '',
            fullName: '',
            phone: '',
            password: '',
            roleId: '',
            fillialId: me?.fillialId ?? '',
            status: 'active',
          },
    );
    setDlg(true);
  };

  const save = () => {
    if (!editId) {
      const errs: string[] = [];
      if (!form.username || form.username.length < 3) errs.push(t('users.minId'));
      if (!form.fullName || form.fullName.length < 2) errs.push(t('users.fullNameHint'));
      if (!form.roleId) errs.push(t('users.selectRole'));
      if (!form.fillialId) errs.push(t('users.selectFillial'));
      if (!form.password || !MIN_PASS.test(form.password?.trim())) errs.push(t('users.passwordHint'));
      if (errs.length) {
        toast.error(t('common.error'), errs.join('\n'));
        return;
      }
      createMut.mutate(form);
    } else {
      updateMut.mutate({
        id: editId,
        payload: {
          fullName: form.fullName,
          phone: form.phone || undefined,
          roleId: form.roleId,
          fillialId: form.fillialId || undefined,
          status: form.status,
        },
      });
    }
  };

  const reset = () => {
    if (!resetDlg) return;
    if (!MIN_PASS.test(resetPwd)) {
      toast.error(t('common.error'), t('users.passwordHint'));
      return;
    }
    resetMut.mutate({ id: resetDlg.id, newPassword: resetPwd });
  };

  return (
    <Box>
      <Flex justify="between" mb="3">
        <Heading size="6">{t('menu.users')}</Heading>
        {hasPerm('users.write') && <Button onClick={() => open()}><PlusIcon /> {t('common.create')}</Button>}
      </Flex>

      <Card mb="3">
        <Flex gap="3" wrap="wrap" align="end">
          <Box style={{ maxWidth: 320, flex: 1, minWidth: 200 }}>
            <Text size="2" mb="1" as="div">{t('common.search')}</Text>
            <TextField.Root
              value={q}
              placeholder={t('common.search_user')}
              onChange={(e) => update({ q: e.target.value || undefined, page: undefined })}
            />
          </Box>
        </Flex>
      </Card>

      <Card>
        {isLoading ? (
          <Text color="gray">{t('common.loading')}</Text>
        ) : (
          <table className="azs-table">
            <thead>
              <tr>
                <th>{t('auth.username')}</th>
                <th>{t('common.fullName')}</th>
                <th>{t('common.phone')}</th>
                <th>{t('roles.role')}</th>
                <th>{t('users.fillial')}</th>
                <th>{t('common.status')}</th>
                {showOtpCol && <th style={{ textAlign: 'center' }}>{t('users.colOtp')}</th>}
                <th style={{ textAlign: 'right' }}>{t('common.actions')}</th>
              </tr>
            </thead>
            <tbody>
              {(data?.items ?? []).map((u) => (
                <tr key={u.id}>
                  <td>{u.username}</td>
                  <td>{u.fullName}</td>
                  <td>{u.phone ?? '—'}</td>
                  <td>{roles.find((r) => r.id === u.roleId)?.name ?? '—'}</td>
                  <td>{fillials.find((f) => f.id === u.fillialId)?.name ?? '—'}</td>
                  <td>
                    <Badge color={u.status === 'active' ? 'green' : u.status === 'locked' ? 'red' : 'gray'}>
                      {t(`common.${u.status}`)}
                    </Badge>
                  </td>
                  {showOtpCol && (
                    <td style={{ textAlign: 'center' }}>
                      {linkedSet.has(u.id) ? (
                        <span className="azs-tg-pill" title={t('users.tgConnected')}><CheckIcon size={12} /> 2FA</span>
                      ) : (
                        <span className="azs-tg-pill is-off" title={t('users.tgNotLinked')}>—</span>
                      )}
                    </td>
                  )}
                  <td style={{ textAlign: 'right' }}>
                    <Flex gap="2" justify="end">
                      {hasPerm('users.write') && (
                        <Button size="1" variant="soft" onClick={() => open(u)}>
                          <PencilIcon size={14} />
                        </Button>
                      )}
                      {hasPerm('users.write') && (
                        <Button
                          size="1"
                          variant="soft"
                          color="amber"
                          onClick={() => {
                            setResetDlg(u);
                            setResetPwd('');
                          }}
                          title={t('users.resetPassword')}
                        >
                          <KeyIcon size={14} />
                        </Button>
                      )}
                      {hasPerm('users.delete') && u.id !== me?.id && (
                        <Button size="1" variant="soft" color="red" onClick={() => setConfirm(u)}>
                          <TrashIcon size={14} />
                        </Button>
                      )}
                    </Flex>
                  </td>
                </tr>
              ))}
              {(data?.items.length ?? 0) === 0 && (
                <tr>
                  <td colSpan={showOtpCol ? 8 : 7} style={{ textAlign: 'center', color: 'var(--gray-11)' }}>
                    {t('common.empty')}
                  </td>
                </tr>
              )}
            </tbody>
          </table>
        )}
      </Card>

      <Pagination
        page={page}
        limit={limit}
        total={data?.total ?? 0}
        onPageChange={(n) => update({ page: n <= 1 ? undefined : String(n) })}
        onLimitChange={(n) =>
          update({ limit: n === DEFAULT_LIMIT ? undefined : String(n), page: undefined })
        }
      />

      <Dialog.Root
        open={dlg}
        onOpenChange={(o) => {
          setDlg(o);
          if (!o) setForm({});
        }}
      >
        <Dialog.Content maxWidth="500px">
          <Dialog.Title mb="0" style={{ position: 'absolute', width: 1, height: 1, overflow: 'hidden', clip: 'rect(0 0 0 0)' }}>
            {editId ? t('users.editUser') : t('users.newUser')}
          </Dialog.Title>

          <div className="azs-form-head">
            <div className="azs-form-avatar">
              {editId ? (form.fullName?.trim()?.[0] || '?') : '+'}
            </div>
            <div style={{ minWidth: 0 }}>
              <Text as="div" size="4" weight="bold">
                {editId ? t('users.editUser') : t('users.newUser')}
              </Text>
              <Text as="div" size="1" color="gray" style={{ overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
                {editId ? (form.fullName || '—') : t('users.newUserHint')}
              </Text>
            </div>
          </div>

          <div className="azs-form-fields" style={{ marginTop: 18 }}>
            {!editId && (
              <div className="azs-form-field">
                <label className="azs-form-label">{t('auth.username')}</label>
                <TextField.Root
                  size="3"
                  value={form.username ?? ''}
                  onChange={(e) => setForm({ ...form, username: e.target.value.trim() })}
                  autoFocus
                />
              </div>
            )}
            <div className="azs-form-field">
              <label className="azs-form-label">{t('common.fullName')}</label>
              <TextField.Root
                size="3"
                value={form.fullName ?? ''}
                onChange={(e) => setForm({ ...form, fullName: e.target.value })}
              />
            </div>
            <div className="azs-form-field">
              <label className="azs-form-label">{t('common.phone')}</label>
              <TextField.Root
                size="3"
                placeholder="+998 90 ..."
                value={form.phone ?? ''}
                onChange={(e) => setForm({ ...form, phone: e.target.value })}
              />
            </div>
            {!editId && (
              <div className="azs-form-field">
                <label className="azs-form-label">{t('auth.password')}</label>
                <TextField.Root
                  size="3"
                  type="password"
                  value={form.password ?? ''}
                  onChange={(e) => setForm({ ...form, password: e.target.value })}
                />
                <span className="azs-form-hint">{t('users.passwordHint')}</span>
              </div>
            )}

            <Grid columns="2" gap="3">
              <div className="azs-form-field">
                <label className="azs-form-label">{t('roles.role')}</label>
                <Select.Root size="3" value={form.roleId ?? ''} onValueChange={(v) => setForm({ ...form, roleId: v })}>
                  <Select.Trigger placeholder="—" />
                  <Select.Content>
                    {/* Super-admins are auto-provisioned per station — not creatable
                        here. The current role stays visible in edit mode so the
                        branch super-admin still displays. */}
                    {roles
                      .filter((r) => !r.isSuperAdmin || r.id === form.roleId)
                      .map((r) => (
                        <Select.Item key={r.id} value={r.id}>
                          {r.name}
                        </Select.Item>
                      ))}
                  </Select.Content>
                </Select.Root>
              </div>
              <div className="azs-form-field">
                <label className="azs-form-label">{t('users.fillial')}</label>
                {/* Locked to the acting branch — every user belongs to the current
                    station; cross-branch user management is not allowed. */}
                <Select.Root size="3" value={form.fillialId ?? me?.fillialId ?? ''} disabled>
                  <Select.Trigger placeholder="—" />
                  <Select.Content>
                    {fillials.map((f) => (
                      <Select.Item key={f.id} value={f.id}>
                        {f.name}
                      </Select.Item>
                    ))}
                  </Select.Content>
                </Select.Root>
              </div>
            </Grid>

            {editId && (
              <div className="azs-form-field">
                <label className="azs-form-label">{t('common.status')}</label>
                <Select.Root size="3" value={form.status ?? 'active'} onValueChange={(v) => setForm({ ...form, status: v })}>
                  <Select.Trigger />
                  <Select.Content>
                    <Select.Item value="active">{t('common.active')}</Select.Item>
                    <Select.Item value="disabled">{t('common.disabled')}</Select.Item>
                  </Select.Content>
                </Select.Root>
              </div>
            )}

            {editId && tg?.available && (
              <div className="azs-form-section">
                <div className="azs-form-section-title"><ShieldIcon size={15} /> {t('users.telegram2fa')}</div>
                {!tg.botConfigured ? (
                  <Text size="1" color="gray">
                    {tg.reason === 'enc_key' ? t('users.tgEncKeyError') : t('users.tgBotNotConfigured')}
                  </Text>
                ) : tg.linked ? (
                  <Flex align="center" justify="between" gap="2">
                    <span className="azs-tg-pill"><CheckIcon size={12} /> {t('users.tgConnected')}</span>
                    <Button
                      size="1"
                      variant="soft"
                      color="red"
                      onClick={() => editId && tgUnlinkMut.mutate(editId)}
                      disabled={tgUnlinkMut.isPending}
                    >
                      {t('users.tgDisconnect')}
                    </Button>
                  </Flex>
                ) : tg.linkUrl ? (
                  <Flex direction="column" gap="2">
                    <div className="azs-alert azs-alert--warn">
                      <span className="azs-alert__icon"><ShieldIcon size={16} /></span>
                      <div className="azs-alert__body">
                        <div className="azs-alert__text">{t('users.tg2faRecommend')}</div>
                      </div>
                    </div>
                    <Flex align="center" justify="between" gap="2" wrap="wrap">
                      <Text size="1" color="gray">{t('users.tgNotLinkedHint')}</Text>
                      <button type="button" className="azs-tg-connect-btn" onClick={() => setQrOpen(true)}>
                        <TelegramGlyph size={17} />
                        {t('users.tgConnect')}
                      </button>
                    </Flex>
                  </Flex>
                ) : null}
              </div>
            )}
          </div>

          <div className="azs-form-foot">
            <Dialog.Close>
              <Button variant="soft" color="gray" size="2">
                {t('common.cancel')}
              </Button>
            </Dialog.Close>
            <Button onClick={save} size="2" disabled={createMut.isPending || updateMut.isPending}>
              {createMut.isPending || updateMut.isPending ? '…' : t('common.save')}
            </Button>
          </div>
        </Dialog.Content>
      </Dialog.Root>

      {/* Telegram link QR — opened from the user-detail "Connect" button. Polls in
          the background (the user-detail query) and auto-closes once linked. */}
      <Dialog.Root open={qrOpen} onOpenChange={setQrOpen}>
        <Dialog.Content maxWidth="360px">
          <Dialog.Title style={{ position: 'absolute', width: 1, height: 1, overflow: 'hidden', clip: 'rect(0 0 0 0)' }}>
            {t('users.tgConnectTitle')}
          </Dialog.Title>
          <Flex direction="column" align="center" gap="3">
            <div className="azs-qr-modal-head">
              <TelegramGlyph size={42} />
              <Text as="div" size="4" weight="bold" align="center">{t('users.tgConnectTitle')}</Text>
              <Text as="div" size="1" color="gray" align="center" style={{ maxWidth: 280 }}>
                {t('users.tgScanHint')}
              </Text>
            </div>

            {tg?.linkUrl && <TelegramQR value={tg.linkUrl} size={210} />}

            <div className="azs-qr-waiting">
              <span className="azs-pulse-dot" />
              {t('users.tgWaiting')}
            </div>

            {tg?.linkUrl && (
              <a href={tg.linkUrl} target="_blank" rel="noopener noreferrer" className="azs-tg-link">
                <TelegramGlyph size={15} />
                {t('users.tgOpenLink')}
              </a>
            )}
          </Flex>
        </Dialog.Content>
      </Dialog.Root>

      <Dialog.Root open={!!resetDlg} onOpenChange={(o) => !o && setResetDlg(null)}>
        <Dialog.Content maxWidth="380px">
          <Dialog.Title>
            {t('users.resetPassword')} — {resetDlg?.username}
          </Dialog.Title>
          <Box my="3">
            <Text size="2">{t('users.newPassword')}</Text>
            <TextField.Root type="password" value={resetPwd} onChange={(e) => setResetPwd(e.target.value)} autoFocus />
            <Text size="1" color="gray">
              {t('users.passwordHint')}
            </Text>
          </Box>
          <Flex justify="end" gap="2">
            <Dialog.Close>
              <Button variant="soft" color="gray">
                {t('common.cancel')}
              </Button>
            </Dialog.Close>
            <Button color="amber" onClick={reset} disabled={resetMut.isPending}>
              {resetMut.isPending ? '…' : t('common.save')}
            </Button>
          </Flex>
        </Dialog.Content>
      </Dialog.Root>

      <ConfirmDialog
        open={!!confirm}
        title={t('common.deleteConfirm')}
        description={
          confirm ? `${confirm.fullName} (${confirm.username})\n${t('common.deleteConfirmDesc')}` : undefined
        }
        destructive
        onConfirm={() => confirm && deleteMut.mutate(confirm.id)}
        onClose={() => setConfirm(null)}
      />
    </Box>
  );
}
