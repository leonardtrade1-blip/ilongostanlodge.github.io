// Re-exports the shared browser/Worker lifecycle engine so there is exactly one implementation.
import '../../public/assets/js/booking-lifecycle.js';

const lifecycle = globalThis.IlongostanLifecycle;

export const {
  DEFAULT_UNPAID_HOLD_UNTIL,
  DEFAULT_CHECK_OUT_TIME,
  CANCEL_SOURCES,
  computeBookingLifecycle,
  nextTransitionMs,
  mergeBookingRecords,
  statusRank,
  normalizeStatus,
  normalizePaymentState,
  normalizeCancelSource,
  eatMs,
} = lifecycle;

export default lifecycle;
