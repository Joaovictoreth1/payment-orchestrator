export const challengeStates = ['pending', 'succeeded', 'failed', 'abandoned'] as const;
export type ChallengeState = typeof challengeStates[number];
export const checkoutActions = ['approved', 'declined', 'start_3ds', 'pass_3ds', 'fail_3ds', 'abandon_3ds'] as const;
export type CheckoutAction = typeof checkoutActions[number];

export function checkoutAction(value: string | null): value is CheckoutAction {
  return checkoutActions.some((action) => action === value);
}

export function challengeTransition(method: string, current: ChallengeState | null, action: CheckoutAction) {
  if (action === 'approved' || action === 'declined') {
    if (!current) return { payment: action };
  } else if (method === 'CARD') {
    if (action === 'start_3ds' && !current) return { state: 'pending' as const };
    if (current === 'pending') {
      if (action === 'pass_3ds') return { state: 'succeeded' as const, payment: 'approved' as const };
      if (action === 'fail_3ds') return { state: 'failed' as const, payment: 'declined' as const };
      if (action === 'abandon_3ds') return { state: 'abandoned' as const, payment: 'declined' as const };
    }
  }
}
