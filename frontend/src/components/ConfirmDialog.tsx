import { AlertDialog, Button, Flex } from '@radix-ui/themes';
import { useTranslation } from 'react-i18next';
import { TrashIcon, AlertIcon } from './statIcons';

interface Props {
  open: boolean;
  title: string;
  description?: string;
  confirmText?: string;
  cancelText?: string;
  destructive?: boolean;
  onConfirm: () => unknown | Promise<unknown>;
  onClose: () => void;
  /** Optional extra content (e.g. a payment-method select) under the description. */
  children?: React.ReactNode;
}

export default function ConfirmDialog({
  open, title, description, confirmText, cancelText, destructive, onConfirm, onClose, children,
}: Props) {
  const { t } = useTranslation();
  return (
    <AlertDialog.Root open={open} onOpenChange={(o) => !o && onClose()}>
      <AlertDialog.Content maxWidth="430px">
        <div className="azs-confirm-head">
          <div className={`azs-confirm-icon${destructive ? ' is-danger' : ''}`}>
            {destructive ? <TrashIcon size={20} /> : <AlertIcon size={20} />}
          </div>
          <div className="azs-confirm-body">
            <AlertDialog.Title mb="1">{title}</AlertDialog.Title>
            {description && (
              <AlertDialog.Description size="2" color="gray" style={{ whiteSpace: 'pre-line' }}>
                {description}
              </AlertDialog.Description>
            )}
            {children && <div style={{ marginTop: 10 }}>{children}</div>}
          </div>
        </div>
        <Flex gap="2" mt="4" justify="end">
          <AlertDialog.Cancel>
            <Button variant="soft" color="gray">{cancelText ?? t('common.cancel')}</Button>
          </AlertDialog.Cancel>
          <AlertDialog.Action>
            <Button color={destructive ? 'red' : 'indigo'} onClick={() => { void onConfirm(); }}>
              {confirmText ?? t('common.confirm')}
            </Button>
          </AlertDialog.Action>
        </Flex>
      </AlertDialog.Content>
    </AlertDialog.Root>
  );
}
