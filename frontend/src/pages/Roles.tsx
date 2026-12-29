import { useMemo, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { useQuery } from '@tanstack/react-query';
import {
  Badge, Box, Button, Card, Checkbox, Dialog, Flex, Grid, Heading, RadioGroup, Text, TextField,
} from '@radix-ui/themes';
import { api } from '@/api/client';
import { useApiMutation } from '@/hooks/useApiMutation';
import ConfirmDialog from '@/components/ConfirmDialog';
import { useAuthStore } from '@/store/auth';
import { toast } from '@/store/toast';
import { ShieldIcon, PlusIcon, PencilIcon, TrashIcon } from '@/components/statIcons';

interface Permission { id: string; code: string; resource: string; action: string; }
interface Role {
  id: string; name: string; description?: string; permissions: string[];
  isSuperAdmin: boolean; systemRole: string;
  /** Sales scope: true → own current-shift sales only; false → all; null →
   *  legacy default (scoped only when the role is named 'Operator'). */
  salesScopeShift?: boolean | null;
}

export default function RolesPage() {
  const { t } = useTranslation();
  const hasPerm = useAuthStore((s) => s.hasPerm);
  const [dlg, setDlg] = useState(false);
  const [confirm, setConfirm] = useState<Role | null>(null);
  const [editId, setEditId] = useState<string | null>(null);
  const [form, setForm] = useState<{
    name: string; description?: string; permissions: string[]; salesScopeShift: boolean;
  }>({ name: '', description: '', permissions: [], salesScopeShift: false });

  const { data: roles = [], isLoading } = useQuery<Role[]>({
    queryKey: ['roles'], queryFn: () => api.get('/roles').then((r) => r.data),
  });
  const { data: perms = [] } = useQuery<Permission[]>({
    queryKey: ['permissions'], queryFn: () => api.get('/permissions').then((r) => r.data),
  });

  const grouped = useMemo(() => {
    const m = new Map<string, Permission[]>();
    for (const p of perms) {
      if (!m.has(p.resource)) m.set(p.resource, []);
      m.get(p.resource)!.push(p);
    }
    return Array.from(m.entries()).sort(([a], [b]) => a.localeCompare(b));
  }, [perms]);

  const createMut = useApiMutation<typeof form, Role>({
    mutationFn: (payload) => api.post('/roles', payload).then((r) => r.data),
    successTitle: t('common.created'),
    invalidate: [['roles']],
    onSuccess: () => setDlg(false),
  });
  const updateMut = useApiMutation<{ id: string; payload: typeof form }, Role>({
    mutationFn: ({ id, payload }) => api.patch(`/roles/${id}`, payload).then((r) => r.data),
    successTitle: t('common.updated'),
    invalidate: [['roles']],
    onSuccess: () => setDlg(false),
  });
  const deleteMut = useApiMutation<string, any>({
    mutationFn: (id) => api.delete(`/roles/${id}`).then((r) => r.data),
    successTitle: t('common.deleted'),
    invalidate: [['roles']],
    onSuccess: () => setConfirm(null),
  });

  const open = (r?: Role) => {
    setEditId(r?.id ?? null);
    setForm(
      r
        ? {
            name: r.name,
            description: r.description ?? '',
            permissions: [...r.permissions],
            // NULL = legacy default: only the 'Operator' role is shift-scoped.
            salesScopeShift: r.salesScopeShift ?? r.name === 'Operator',
          }
        : { name: '', description: '', permissions: [], salesScopeShift: false },
    );
    setDlg(true);
  };

  const togglePerm = (code: string) =>
    setForm((f) => ({
      ...f,
      permissions: f.permissions.includes(code)
        ? f.permissions.filter((c) => c !== code)
        : [...f.permissions, code],
    }));

  const toggleResource = (res: string, on: boolean) => {
    const codes = (grouped.find(([r]) => r === res)?.[1] ?? []).map((p) => p.code);
    setForm((f) => ({
      ...f,
      permissions: on
        ? Array.from(new Set([...f.permissions, ...codes]))
        : f.permissions.filter((c) => !codes.includes(c)),
    }));
  };

  const save = () => {
    if (!form.name || form.name.length < 2) {
      toast.error(t('common.error'), t('roles.enterName'));
      return;
    }
    if (editId) updateMut.mutate({ id: editId, payload: form });
    else createMut.mutate(form);
  };

  return (
    <Box>
      <Flex justify="between" mb="3">
        <Heading size="6">{t('menu.roles')}</Heading>
        {hasPerm('roles.write') && <Button onClick={() => open()}><PlusIcon /> {t('common.create')}</Button>}
      </Flex>

      <Card>
        {isLoading ? <Text color="gray">{t('common.loading')}</Text> : (
          <table className="azs-table">
            <thead>
              <tr><th>{t('common.name')}</th><th>{t('roles.type')}</th><th>{t('roles.permissions')}</th>
                <th style={{ textAlign: 'right' }}>{t('common.actions')}</th></tr>
            </thead>
            <tbody>
              {roles.map((r) => (
                <tr key={r.id}>
                  <td>
                    <Text weight="medium">{r.name}</Text>
                    {r.description && <Text as="div" size="1" color="gray">{r.description}</Text>}
                  </td>
                  <td><Badge color={r.isSuperAdmin ? 'red' : 'gray'}>{t(`roles.systemRoles.${r.systemRole}`, { defaultValue: r.systemRole })}</Badge></td>
                  <td><Text size="2" color="gray">{t('roles.grants', { n: r.permissions.length })}</Text></td>
                  <td style={{ textAlign: 'right' }}>
                    <Flex gap="2" justify="end">
                      <Button size="1" variant="soft" onClick={() => open(r)}><PencilIcon size={14} /></Button>
                      {!r.isSuperAdmin && hasPerm('roles.delete') && (
                        <Button size="1" variant="soft" color="red" onClick={() => setConfirm(r)}><TrashIcon size={14} /></Button>
                      )}
                    </Flex>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        )}
      </Card>

      <Dialog.Root open={dlg} onOpenChange={setDlg}>
        <Dialog.Content maxWidth="800px">
          <Dialog.Title style={{ position: 'absolute', width: 1, height: 1, overflow: 'hidden', clip: 'rect(0 0 0 0)' }}>
            {editId ? t('roles.editTitle') : t('roles.createTitle')}
          </Dialog.Title>

          <div className="azs-form-head">
            <div className="azs-form-avatar is-cyan"><ShieldIcon size={22} /></div>
            <div style={{ minWidth: 0 }}>
              <Text as="div" size="4" weight="bold">
                {editId ? t('roles.editTitle') : t('roles.createTitle')}
              </Text>
              <Text as="div" size="1" color="gray">
                {editId && form.name ? form.name : t('menu.roles')}
              </Text>
            </div>
          </div>

          <div className="azs-form-fields" style={{ marginTop: 18 }}>
            <Grid columns="2" gap="3">
              <div className="azs-form-field">
                <label className="azs-form-label">{t('common.name')}</label>
                <TextField.Root size="3" value={form.name} onChange={(e) => setForm({ ...form, name: e.target.value })} />
              </div>
              <div className="azs-form-field">
                <label className="azs-form-label">{t('roles.description')}</label>
                <TextField.Root size="3" value={form.description ?? ''} onChange={(e) => setForm({ ...form, description: e.target.value })} />
              </div>
            </Grid>

            <div className="azs-form-field">
              <label className="azs-form-label">{t('roles.permissions')}</label>
              <Box style={{ maxHeight: 360, overflowY: 'auto', paddingRight: 4 }}>
                <Grid columns="3" gap="3">
                  {grouped.map(([res, list]) => {
                    const all = list.every((p) => form.permissions.includes(p.code));
                    const some = list.some((p) => form.permissions.includes(p.code));
                    return (
                      <Card key={res}>
                        <Flex justify="between" align="center">
                          <Text weight="medium">{t(`roles.resources.${res}`, { defaultValue: res })}</Text>
                          <Checkbox
                            checked={all ? true : some ? 'indeterminate' : false}
                            onCheckedChange={(v) => toggleResource(res, v === true)}
                          />
                        </Flex>
                        <Flex direction="column" gap="1" mt="2">
                          {list.map((p) => (
                            <Flex key={p.id} align="center" gap="2">
                              <Checkbox
                                checked={form.permissions.includes(p.code)}
                                onCheckedChange={() => togglePerm(p.code)}
                              />
                              <Text size="2">{t(`roles.actions.${p.action}`, { defaultValue: p.action })}</Text>
                            </Flex>
                          ))}
                          {/* Sales visibility scope — enforced by the backend
                              (SalesController.operatorScope), mirrored in the
                              Sales page UI. */}
                          {res === 'sales' && (
                            <Box mt="1" pt="2" style={{ borderTop: '1px solid var(--gray-4)' }}>
                              <Text as="div" size="1" color="gray" mb="1">
                                {t('roles.salesScope')}
                              </Text>
                              <RadioGroup.Root
                                size="1"
                                value={form.salesScopeShift ? 'shift' : 'all'}
                                onValueChange={(v) =>
                                  setForm((f) => ({ ...f, salesScopeShift: v === 'shift' }))
                                }
                              >
                                <RadioGroup.Item value="shift">
                                  <Text size="2">{t('roles.salesScopeShift')}</Text>
                                </RadioGroup.Item>
                                <RadioGroup.Item value="all">
                                  <Text size="2">{t('roles.salesScopeAll')}</Text>
                                </RadioGroup.Item>
                              </RadioGroup.Root>
                            </Box>
                          )}
                        </Flex>
                      </Card>
                    );
                  })}
                </Grid>
              </Box>
            </div>
          </div>

          <div className="azs-form-foot">
            <Dialog.Close><Button variant="soft" color="gray" size="2">{t('common.cancel')}</Button></Dialog.Close>
            <Button onClick={save} size="2" disabled={createMut.isPending || updateMut.isPending}>
              {(createMut.isPending || updateMut.isPending) ? '…' : t('common.save')}
            </Button>
          </div>
        </Dialog.Content>
      </Dialog.Root>

      <ConfirmDialog
        open={!!confirm}
        title={t('common.deleteConfirm')}
        description={confirm?.name}
        destructive
        onConfirm={() => confirm && deleteMut.mutate(confirm.id)}
        onClose={() => setConfirm(null)}
      />
    </Box>
  );
}
