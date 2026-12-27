import type { AccountCode, BatchResult, IsoWeek } from '@contentops/contracts'
import { useActionToast } from '@/actions/action-toast-context'
import { useIntentMutation } from '@/actions/use-intent-mutation'
import { planChangedKeys, usePlanCommands } from '@/data/plan'
import { accountLabel } from '@/lib/words'
import { useCurrentModel } from '@/shell/model/model-context'
import { rowsWord } from '../shared/plan-text'

export function useWeekApproval(week: IsoWeek) {
  const model = useCurrentModel()
  const commands = usePlanCommands(model.code)
  const toast = useActionToast()
  const invalidates = () => planChangedKeys(model.code)
  const page = (account: AccountCode) => accountLabel(model.accounts, account)

  const revoke = useIntentMutation<{ account: AccountCode }, BatchResult>({
    failed: 'Утверждение не отозвалось',
    run: ({ account }, key) => commands.revokeWeekApproval({ key, week, account }),
    invalidates,
    onSuccess: (result, { account }) =>
      toast.show({
        message: `Утверждение отозвано · ${page(account)} · ${rowsWord(result.results.length)}`,
      }),
  })

  return {
    revoke: (account: AccountCode) => revoke.start({ account }),
    pending: revoke.isPending,
  }
}
