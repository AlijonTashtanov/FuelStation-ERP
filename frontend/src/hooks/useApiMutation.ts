import { useMutation, UseMutationOptions, useQueryClient } from '@tanstack/react-query';
import { toast, toastApiError } from '@/store/toast';

interface Opts<TVar, TRes> {
  mutationFn: (vars: TVar) => Promise<TRes>;
  successTitle?: string;
  successDescription?: string | ((res: TRes, vars: TVar) => string | undefined);
  errorTitle?: string;
  invalidate?: Array<readonly any[]>;
  onSuccess?: (res: TRes, vars: TVar) => void;
  onError?: (err: any, vars: TVar) => void;
}

/**
 * Standard mutation wrapper:
 *  - shows success toast
 *  - shows error toast (parsed from API)
 *  - invalidates passed query keys
 */
export function useApiMutation<TVar = void, TRes = unknown>(opts: Opts<TVar, TRes>) {
  const qc = useQueryClient();
  return useMutation<TRes, any, TVar>({
    mutationFn: opts.mutationFn,
    onSuccess: (res, vars) => {
      if (opts.successTitle) {
        const desc = typeof opts.successDescription === 'function'
          ? opts.successDescription(res, vars)
          : opts.successDescription;
        toast.success(opts.successTitle, desc);
      }
      if (opts.invalidate) {
        for (const key of opts.invalidate) qc.invalidateQueries({ queryKey: key as any });
      }
      opts.onSuccess?.(res, vars);
    },
    onError: (err, vars) => {
      toastApiError(err, opts.errorTitle ?? 'Xatolik');
      opts.onError?.(err, vars);
    },
  });
}
