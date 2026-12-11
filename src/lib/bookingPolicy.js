export const BOOKING_MODES = ['free_for_all', 'members', 'paid'];
export const MEMBERSHIP_REQUIRED_STAYS = 7;

export const BOOKING_MODE_META = {
  free_for_all: {
    id: 'free_for_all',
    label: 'Free for All',
    shortLabel: 'FREE FOR ALL',
    description: 'Anyone can make unpaid, 50% partial (2+ nights), or full paid bookings.',
  },
  members: {
    id: 'members',
    label: 'Members',
    shortLabel: 'MEMBERS',
    description: 'Only Members (7+ completed stays; 1 day = 1 stay) may book unpaid. Non-members must pay in full.',
  },
  paid: {
    id: 'paid',
    label: 'Paid',
    shortLabel: 'PAID',
    description: 'Full payment required for everyone. 50% partial payment is allowed only for stays longer than 1 night.',
  },
};

export const ZERO_REFUND_CORE_POLICY = {
  strictZeroOnlineRefunds: true,
  prePaymentNotice:
    'Please choose your room carefully. After payment, no refunds or downgrades are allowed — only room upgrades. You may still cancel online with zero refund. For genuine emergencies or special cases, contact the hotel front desk directly (non-qualifying cases will not be refunded).',
  prePaymentCheckboxLabel:
    'I understand: no refunds or downgrades after payment (upgrades only); emergency cases go through the front desk.',
  paidCancelNotice:
    'Cancelling this paid booking online carries zero refund (TZS 0). For genuine emergencies or special cases, contact the front desk directly — non-qualifying cases will not be refunded.',
  paidUpgradeOnlyNotice:
    'Paid reservations allow upgrades only (no downgrades and zero online refunds). Contact the front desk for emergency cases.',
  unpaidModifyNotice:
    'Unpaid reservations can be upgraded or downgraded to any available room under the same booking reference.',
};

function canonBranch(slugOrId) {
  const s = String(slugOrId || '').trim().toLowerCase();
  if (s === 'lodge3' || s === 'dodoma') return 'dodoma';
  if (s === 'lodge2' || s === 'mbeya') return 'mbeya';
  if (s === 'lodge1' || s === 'dar' || s === 'dar-es-salaam') return 'dar';
  return s;
}

export function normalizeBookingModeValue(val, fallback = 'free_for_all') {
  const clean = String(val || '').trim().toLowerCase();
  return BOOKING_MODES.includes(clean) ? clean : fallback;
}

export function normalizeBranchOverrideMode(val) {
  if (val === null || val === undefined) return null;
  const clean = String(val).trim().toLowerCase();
  if (!clean || clean === 'inherit' || clean === 'global' || clean === 'default') return null;
  return BOOKING_MODES.includes(clean) ? clean : null;
}

export function normalizeBookingModeSettings(raw = {}) {
  const src = raw && typeof raw === 'object' ? raw : {};
  const branches = src.branches && typeof src.branches === 'object' ? src.branches : {};
  const threshold = Math.max(1, Math.min(365, Math.round(Number(src.membershipThresholdDays) || MEMBERSHIP_REQUIRED_STAYS)));
  return {
    mode: normalizeBookingModeValue(src.mode, 'free_for_all'),
    branches: {
      dodoma: normalizeBranchOverrideMode(branches.dodoma),
      mbeya: normalizeBranchOverrideMode(branches.mbeya),
      dar: normalizeBranchOverrideMode(branches.dar),
    },
    membershipThresholdDays: threshold,
    paymentGatewayEnabled: Boolean(src.paymentGatewayEnabled),
  };
}

export function resolveEffectiveBookingMode(settings, slugOrId) {
  const bm = settings?.bookingMode || normalizeBookingModeSettings({});
  const slug = canonBranch(slugOrId);
  const override = slug ? normalizeBranchOverrideMode(bm.branches?.[slug]) : null;
  return override || normalizeBookingModeValue(bm.mode, 'free_for_all');
}

export function computePartialPaymentRequirement(totalTzs, nights) {
  const cleanTotal = Math.max(0, Math.round(Number(totalTzs) || 0));
  const cleanNights = Math.max(1, Math.round(Number(nights) || 1));
  if (cleanNights <= 1) {
    return { allowed: false, amountTzs: 0, daysEquivalent: 0, ratio: 0 };
  }
  return {
    allowed: true,
    amountTzs: Math.round(cleanTotal / 2),
    daysEquivalent: cleanNights / 2,
    ratio: 0.5,
  };
}

export function evaluateBookingPaymentRules({
  mode = 'free_for_all',
  nights = 1,
  totalTzs = 0,
  isMember = false,
  completedStays = 0,
  threshold = MEMBERSHIP_REQUIRED_STAYS,
  paymentGatewayEnabled = false,
} = {}) {
  const effectiveMode = normalizeBookingModeValue(mode, 'free_for_all');
  const meta = BOOKING_MODE_META[effectiveMode];
  const cleanNights = Math.max(1, Math.round(Number(nights) || 1));
  const cleanTotal = Math.max(0, Math.round(Number(totalTzs) || 0));
  const cleanThreshold = Math.max(1, Math.round(Number(threshold) || MEMBERSHIP_REQUIRED_STAYS));
  const cleanCompleted = Math.max(0, Math.round(Number(completedStays) || 0));
  const memberQualified = Boolean(isMember || cleanCompleted >= cleanThreshold);
  const partialInfo = computePartialPaymentRequirement(cleanTotal, cleanNights);

  let allowedOptions = ['unpaid', 'full'];
  let defaultOption = 'unpaid';
  let partialAllowed = partialInfo.allowed;
  let requiresPaymentNotice = false;

  if (effectiveMode === 'free_for_all') {
    allowedOptions = partialInfo.allowed ? ['unpaid', 'partial', 'full'] : ['unpaid', 'full'];
    defaultOption = 'unpaid';
    partialAllowed = partialInfo.allowed;
    requiresPaymentNotice = false;
  } else if (effectiveMode === 'members') {
    requiresPaymentNotice = true;
    if (memberQualified) {
      allowedOptions = partialInfo.allowed ? ['unpaid', 'partial', 'full'] : ['unpaid', 'full'];
      defaultOption = 'unpaid';
      partialAllowed = partialInfo.allowed;
    } else {
      allowedOptions = ['full'];
      defaultOption = 'full';
      partialAllowed = false;
    }
  } else if (effectiveMode === 'paid') {
    requiresPaymentNotice = true;
    if (partialInfo.allowed) {
      allowedOptions = ['full', 'partial'];
      defaultOption = 'full';
      partialAllowed = true;
    } else {
      allowedOptions = ['full'];
      defaultOption = 'full';
      partialAllowed = false;
    }
  }

  return {
    mode: effectiveMode,
    modeLabel: meta.label,
    modeShortLabel: meta.shortLabel,
    modeDescription: meta.description,
    nights: cleanNights,
    totalTzs: cleanTotal,
    allowedOptions,
    defaultOption,
    partialAllowed,
    partialAmountTzs: partialAllowed ? partialInfo.amountTzs : 0,
    partialDaysEquivalent: partialAllowed ? partialInfo.daysEquivalent : 0,
    fullAmountTzs: cleanTotal,
    requiresPaymentNotice,
    isMember: memberQualified,
    completedStays: cleanCompleted,
    membershipThreshold: cleanThreshold,
    staysRemaining: Math.max(0, cleanThreshold - cleanCompleted),
    paymentGatewayEnabled: Boolean(paymentGatewayEnabled),
    policy: ZERO_REFUND_CORE_POLICY,
  };
}

export function validateBookingPaymentSubmission({
  mode = 'free_for_all',
  requestedOption = '',
  requestedAmountTzs = null,
  noRefundAcknowledged = false,
  nights = 1,
  totalTzs = 0,
  isMember = false,
  completedStays = 0,
  threshold = MEMBERSHIP_REQUIRED_STAYS,
  paymentGatewayEnabled = false,
  verifiedPayment = null,
} = {}) {
  const effectiveMode = normalizeBookingModeValue(mode, 'free_for_all');
  const cleanNights = Math.max(1, Math.round(Number(nights) || 1));
  const cleanTotal = Math.max(0, Math.round(Number(totalTzs) || 0));
  const cleanThreshold = Math.max(1, Math.round(Number(threshold) || MEMBERSHIP_REQUIRED_STAYS));
  const cleanCompleted = Math.max(0, Math.round(Number(completedStays) || 0));
  const memberQualified = Boolean(isMember || cleanCompleted >= cleanThreshold);
  const partialInfo = computePartialPaymentRequirement(cleanTotal, cleanNights);

  const rawOpt = String(requestedOption || '').trim().toLowerCase();
  let paymentOption = rawOpt;
  if (!paymentOption) {
    paymentOption = effectiveMode === 'free_for_all' || (effectiveMode === 'members' && memberQualified)
      ? 'unpaid'
      : 'full';
  }
  if (!['unpaid', 'partial', 'full'].includes(paymentOption)) {
    return {
      ok: false,
      status: 400,
      code: 'INVALID_PAYMENT_OPTION',
      error: 'Payment option must be unpaid, partial, or full.',
      bookingMode: effectiveMode,
      refundAmountTzs: 0,
    };
  }

  // Mode 2: Members
  if (effectiveMode === 'members' && !memberQualified) {
    if (paymentOption === 'unpaid') {
      return {
        ok: false,
        status: 403,
        code: 'MEMBERS_ONLY_UNPAID',
        bookingMode: effectiveMode,
        isMember: false,
        completedStays: cleanCompleted,
        membershipThreshold: cleanThreshold,
        staysRemaining: Math.max(0, cleanThreshold - cleanCompleted),
        refundAmountTzs: 0,
        noRefundNotice: ZERO_REFUND_CORE_POLICY.prePaymentNotice,
        error: `Unpaid bookings are reserved for Members (${cleanThreshold} completed stays; you have ${cleanCompleted}/${cleanThreshold}). Full payment is required until you earn Membership.`,
      };
    }
    if (paymentOption === 'partial') {
      return {
        ok: false,
        status: 403,
        code: 'FULL_PAYMENT_REQUIRED_NON_MEMBER',
        bookingMode: effectiveMode,
        isMember: false,
        completedStays: cleanCompleted,
        membershipThreshold: cleanThreshold,
        staysRemaining: Math.max(0, cleanThreshold - cleanCompleted),
        refundAmountTzs: 0,
        noRefundNotice: ZERO_REFUND_CORE_POLICY.prePaymentNotice,
        error: `Non-members must pay in full under Members mode (${cleanCompleted}/${cleanThreshold} completed stays toward Membership).`,
      };
    }
  }

  // Mode 3: Paid
  if (effectiveMode === 'paid') {
    if (paymentOption === 'unpaid') {
      return {
        ok: false,
        status: 403,
        code: 'PAID_MODE_NO_UNPAID',
        bookingMode: effectiveMode,
        refundAmountTzs: 0,
        noRefundNotice: ZERO_REFUND_CORE_POLICY.prePaymentNotice,
        error: cleanNights > 1
          ? 'Unpaid bookings are disabled under Paid mode. Choose full payment or exact 50% partial payment.'
          : 'Unpaid bookings are disabled under Paid mode. 1-night stays require full payment.',
      };
    }
  }

  // Partial payment rules (strictly >1 night & exact 50% of stay total)
  if (paymentOption === 'partial') {
    if (!partialInfo.allowed) {
      return {
        ok: false,
        status: 400,
        code: 'PARTIAL_REQUIRES_MULTI_DAY',
        bookingMode: effectiveMode,
        nights: cleanNights,
        refundAmountTzs: 0,
        error: 'Partial payment (50%) is only available for stays longer than 1 night. 1-night stays require full payment.',
      };
    }
    if (requestedAmountTzs !== null && requestedAmountTzs !== undefined && requestedAmountTzs !== '') {
      const parsedAmt = Math.round(Number(requestedAmountTzs));
      if (!Number.isFinite(parsedAmt) || parsedAmt !== partialInfo.amountTzs) {
        return {
          ok: false,
          status: 400,
          code: 'INVALID_PARTIAL_AMOUNT',
          bookingMode: effectiveMode,
          expectedPartialAmountTzs: partialInfo.amountTzs,
          partialDaysEquivalent: partialInfo.daysEquivalent,
          nights: cleanNights,
          refundAmountTzs: 0,
          error: `Partial payment must be exactly half the stay total (TZS ${partialInfo.amountTzs.toLocaleString()} for ${partialInfo.daysEquivalent} of ${cleanNights} days).`,
        };
      }
    }
  }

  // Pre-payment zero-refund & upgrade-only acknowledgement required before any paid/partial booking
  if (paymentOption !== 'unpaid' && noRefundAcknowledged !== true) {
    return {
      ok: false,
      status: 400,
      code: 'NO_REFUND_ACK_REQUIRED',
      bookingMode: effectiveMode,
      paymentOption,
      refundAmountTzs: 0,
      noRefundNotice: ZERO_REFUND_CORE_POLICY.prePaymentNotice,
      error: ZERO_REFUND_CORE_POLICY.prePaymentNotice,
    };
  }

  if (paymentOption === 'unpaid') {
    return {
      ok: true,
      bookingMode: effectiveMode,
      paymentOption: 'unpaid',
      requiredAmountTzs: 0,
      paidAmountTzs: 0,
      paymentState: 'unpaid',
      bookingStatus: 'confirmed_unpaid',
      noRefundAcknowledged: Boolean(noRefundAcknowledged),
      refundAmountTzs: 0,
    };
  }

  const requiredAmountTzs = paymentOption === 'full' ? cleanTotal : partialInfo.amountTzs;
  const verifiedAmt = Math.round(Number(verifiedPayment?.amountTzs || 0));
  if (verifiedPayment && verifiedPayment.verified === true && verifiedAmt >= requiredAmountTzs && requiredAmountTzs > 0) {
    return {
      ok: true,
      bookingMode: effectiveMode,
      paymentOption,
      requiredAmountTzs,
      paidAmountTzs: verifiedAmt,
      paymentState: verifiedAmt >= cleanTotal ? 'paid' : 'partial',
      bookingStatus: 'deposit_paid',
      noRefundAcknowledged: true,
      paymentRef: String(verifiedPayment.reference || '').slice(0, 80),
      paymentMethod: String(verifiedPayment.method || 'ONLINE').slice(0, 40),
      refundAmountTzs: 0,
    };
  }

  return {
    ok: false,
    status: 402,
    code: 'PAYMENT_REQUIRED',
    paymentGatewayReady: Boolean(paymentGatewayEnabled),
    bookingMode: effectiveMode,
    paymentOption,
    requiredAmountTzs,
    totalTzs: cleanTotal,
    nights: cleanNights,
    partialDaysEquivalent: paymentOption === 'partial' ? partialInfo.daysEquivalent : 0,
    refundAmountTzs: 0,
    noRefundNotice: ZERO_REFUND_CORE_POLICY.prePaymentNotice,
    error: paymentGatewayEnabled
      ? `Complete payment of TZS ${requiredAmountTzs.toLocaleString()} to confirm this reservation.`
      : `Online checkout is being activated. This reservation requires TZS ${requiredAmountTzs.toLocaleString()} (${paymentOption === 'partial' ? `50% partial — ${partialInfo.daysEquivalent} of ${cleanNights} days` : 'full payment'}) before confirmation. Please call or WhatsApp reception to complete payment.`,
  };
}

export function evaluateModificationPolicy({
  mode = 'free_for_all',
  isPaidOrDeposit = false,
  oldPricePerNight = 0,
  newPricePerNight = 0,
  oldNights = 1,
  newNights = 1,
  oldTotalTzs = 0,
  newTotalTzs = 0,
  roomChanged = false,
  datesChanged = false,
  nameChanged = false,
} = {}) {
  const effectiveMode = normalizeBookingModeValue(mode, 'free_for_all');
  if (!isPaidOrDeposit) {
    return {
      ok: true,
      mode: effectiveMode,
      allowDowngrade: true,
      refundAmountTzs: 0,
    };
  }
  if (nameChanged) {
    return {
      ok: false,
      status: 403,
      code: 'PAID_NAME_LOCKED',
      mode: effectiveMode,
      refundAmountTzs: 0,
      error: 'Primary guest name is locked after payment. Add co-travelers in stay notes or contact the front desk with ID.',
    };
  }
  if (newNights < oldNights) {
    return {
      ok: false,
      status: 403,
      code: 'PAID_UPGRADE_ONLY',
      mode: effectiveMode,
      refundAmountTzs: 0,
      error: 'Paid bookings cannot be shortened online and carry zero refunds. Only upgrades or stay extensions are allowed — contact the front desk for emergency cases.',
    };
  }
  if (roomChanged && !(newPricePerNight > oldPricePerNight && newTotalTzs > oldTotalTzs)) {
    return {
      ok: false,
      status: 403,
      code: 'PAID_UPGRADE_ONLY',
      mode: effectiveMode,
      refundAmountTzs: 0,
      error: 'Downgrades and refunds are not allowed after payment. Only upgrades to a higher-priced room are allowed — contact the front desk for emergency cases.',
    };
  }
  if (!roomChanged && datesChanged && newTotalTzs < oldTotalTzs) {
    return {
      ok: false,
      status: 403,
      code: 'PAID_UPGRADE_ONLY',
      mode: effectiveMode,
      refundAmountTzs: 0,
      error: 'Paid bookings cannot reduce total stay value online (zero refunds). Contact the front desk for emergency cases.',
    };
  }
  return {
    ok: true,
    mode: effectiveMode,
    allowDowngrade: false,
    refundAmountTzs: 0,
  };
}

export function buildPublicBookingPolicy(settings, slugOrId) {
  const bm = settings?.bookingMode || normalizeBookingModeSettings({});
  const effectiveMode = resolveEffectiveBookingMode(settings, slugOrId);
  const meta = BOOKING_MODE_META[effectiveMode];
  return {
    mode: effectiveMode,
    modeLabel: meta.label,
    modeShortLabel: meta.shortLabel,
    modeDescription: meta.description,
    globalMode: bm.mode,
    branches: bm.branches,
    membershipThresholdDays: bm.membershipThresholdDays,
    paymentGatewayEnabled: Boolean(bm.paymentGatewayEnabled),
    policy: ZERO_REFUND_CORE_POLICY,
  };
}
