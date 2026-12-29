import { Button, Flex, Select, Text } from '@radix-ui/themes';
import { useTranslation } from 'react-i18next';

export const LIMIT_OPTIONS = [10, 25, 50, 100];
export const DEFAULT_LIMIT = 25;

function getPageNumbers(current: number, total: number): (number | 'l' | 'r')[] {
  if (total <= 7) return Array.from({ length: total }, (_, i) => i + 1);
  if (current <= 4) return [1, 2, 3, 4, 5, 'r', total];
  if (current >= total - 3) return [1, 'l', total - 4, total - 3, total - 2, total - 1, total];
  return [1, 'l', current - 1, current, current + 1, 'r', total];
}

export interface PaginationProps {
  page: number;
  limit: number;
  total: number;
  onPageChange: (page: number) => void;
  onLimitChange?: (limit: number) => void;
  limitOptions?: number[];
}

export default function Pagination({
  page,
  limit,
  total,
  onPageChange,
  onLimitChange,
  limitOptions = LIMIT_OPTIONS,
}: PaginationProps) {
  const { t } = useTranslation();
  const totalPages = Math.max(1, Math.ceil(total / limit));
  const showingFrom = total === 0 ? 0 : (page - 1) * limit + 1;
  const showingTo = Math.min(page * limit, total);

  return (
    <Flex
      gap="3"
      mt="3"
      justify="between"
      align="center"
      wrap="wrap"
      style={{ rowGap: 8 }}
    >
      <Flex gap="2" align="center">
        <Text size="2" color="gray">
          {showingFrom}–{showingTo} / {total}
        </Text>
        {onLimitChange && (
          <Select.Root value={String(limit)} onValueChange={(v) => onLimitChange(Number(v))}>
            <Select.Trigger />
            <Select.Content>
              {limitOptions.map((n) => (
                <Select.Item key={n} value={String(n)}>
                  {n} / {t('common.page')}
                </Select.Item>
              ))}
            </Select.Content>
          </Select.Root>
        )}
      </Flex>

      <Flex gap="1" align="center" wrap="wrap">
        <Button
          size="2"
          variant="soft"
          disabled={page <= 1}
          onClick={() => onPageChange(page - 1)}
        >
          ‹
        </Button>
        {getPageNumbers(page, totalPages).map((p, i) =>
          typeof p === 'number' ? (
            <Button
              key={i}
              size="2"
              variant={p === page ? 'solid' : 'soft'}
              onClick={() => onPageChange(p)}
            >
              {p}
            </Button>
          ) : (
            <Text key={i} size="2" color="gray" mx="1">
              …
            </Text>
          ),
        )}
        <Button
          size="2"
          variant="soft"
          disabled={page >= totalPages}
          onClick={() => onPageChange(page + 1)}
        >
          ›
        </Button>
      </Flex>
    </Flex>
  );
}
