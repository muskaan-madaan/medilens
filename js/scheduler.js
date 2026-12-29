/**
 * Medication Schedule Builder & Exporter (scheduler.js)
 * Converts structured medications + user routine times into:
 * 1. Daily Chronological Timeline
 * 2. Multi-Day Calendar Plan Matrix
 * 3. Printable Fridge Chart Grid (with Early Morning & exact resolved dose times)
 * 4. RFC 5545 (.ics) Calendar Export
 * 5. Plain-Text Shareable Summary
 */

export const DEFAULT_ROUTINE = {
  beforeBreakfast: '07:30',
  breakfast: '08:30',
  lunch: '13:00',
  evening: '17:30',
  dinner: '20:30',
  bedtime: '22:30',
};

export const MEAL_LABELS = {
  empty_stomach: 'Empty stomach',
  before_food: 'Before food',
  with_food: 'With food',
  after_food: 'After food',
  any: 'Any time',
};

/**
 * Local calendar ISO date ("YYYY-MM-DD") avoiding UTC day-shift bugs
 */
export function getLocalIsoDate(date = new Date()) {
  const y = date.getFullYear();
  const m = String(date.getMonth() + 1).padStart(2, '0');
  const d = String(date.getDate()).padStart(2, '0');
  return `${y}-${m}-${d}`;
}

/**
 * Format 24h "HH:MM" to "h:mm AM/PM"
 */
export function formatTime12h(hhmm) {
  if (!hhmm || !hhmm.includes(':')) return hhmm || '';
  const [hStr, mStr] = hhmm.split(':');
  let h = parseInt(hStr, 10);
  const m = parseInt(mStr, 10);
  const ampm = h >= 12 ? 'PM' : 'AM';
  h = h % 12 || 12;
  return `${h}:${String(m).padStart(2, '0')} ${ampm}`;
}

/**
 * Shift a "HH:MM" string by +/- minutes
 */
export function shiftTime(hhmm, deltaMinutes) {
  const [hStr, mStr] = hhmm.split(':');
  let total = parseInt(hStr, 10) * 60 + parseInt(mStr, 10) + deltaMinutes;
  total = ((total % 1440) + 1440) % 1440;
  const h = Math.floor(total / 60);
  const m = total % 60;
  return `${String(h).padStart(2, '0')}:${String(m).padStart(2, '0')}`;
}

/**
 * Human-readable dose unit for a medication form
 */
export function getDoseUnitLabel(form, amount = 1) {
  const f = (form || 'Tablet').toLowerCase();
  if (f === 'syrup' || f === 'suspension') return 'ml';
  if (f === 'inhaler') return amount === 1 ? 'puff' : 'puffs';
  if (f === 'drops') return amount === 1 ? 'drop' : 'drops';
  return amount === 1 ? f : f.endsWith('s') ? f : `${f}s`;
}

/**
 * Format dose quantity for a specific slot
 */
export function formatSlotDose(amount, med) {
  if (!amount) return '';
  const num = Number(amount);
  const unit = getDoseUnitLabel(med?.form, num);
  if (unit === 'ml') {
    return `${num} ml`;
  }
  const numLabel = num === 0.5 ? '½' : num === 0.25 ? '¼' : num === 1.5 ? '1½' : String(num);
  return `${numLabel} ${unit}`;
}

export function slotsToDashCode(slots) {
  if (slots.bedtime && !slots.morning && !slots.afternoon && !slots.evening && !slots.night) {
    return 'HS';
  }
  if (slots.evening) {
    return `${slots.morning || 0}-${slots.afternoon || 0}-${slots.evening || 0}-${slots.night || 0}`;
  }
  return `${slots.morning || 0}-${slots.afternoon || 0}-${slots.night || 0}`;
}

export function describeSlots(slots) {
  const names = [];
  if (slots.morning > 0) names.push('Morning');
  if (slots.afternoon > 0) names.push('Afternoon');
  if (slots.evening > 0) names.push('Evening');
  if (slots.night > 0) names.push('Night');
  if (slots.bedtime > 0) names.push('Bedtime');
  if (names.length === 0) return 'As needed';
  return names.join(', ');
}

/**
 * Resolve exact time bucket and clock time for a (medication, slotKey) pair
 */
export function resolveSlotTiming(med, slotKey, routine = DEFAULT_ROUTINE) {
  const isBefore = med.mealRelation === 'before_food' || med.mealRelation === 'empty_stomach';
  const isAfter = med.mealRelation === 'after_food';

  switch (slotKey) {
    case 'morning':
      if (isBefore) {
        return {
          bucketId: 'early_morning',
          fridgeCol: 'early_morning',
          label: 'Early Morning',
          sublabel: med.mealRelation === 'empty_stomach' ? 'Empty stomach (before breakfast)' : 'Before breakfast',
          time: routine.beforeBreakfast,
          theme: 'amber',
          icon: 'sunrise',
          order: 10,
        };
      }
      return {
        bucketId: 'morning',
        fridgeCol: 'morning',
        label: 'Morning',
        sublabel: isAfter ? 'After breakfast' : med.mealRelation === 'with_food' ? 'With breakfast' : 'Morning dose',
        time: isAfter ? shiftTime(routine.breakfast, 15) : routine.breakfast,
        theme: 'gold',
        icon: 'sun',
        order: 20,
      };

    case 'afternoon':
      if (isBefore) {
        return {
          bucketId: 'afternoon_before',
          fridgeCol: 'afternoon',
          label: 'Before Lunch',
          sublabel: '30 min before lunch',
          time: shiftTime(routine.lunch, -30),
          theme: 'sky',
          icon: 'sun-high',
          order: 30,
        };
      }
      return {
        bucketId: 'afternoon',
        fridgeCol: 'afternoon',
        label: 'Afternoon',
        sublabel: isAfter ? 'After lunch' : med.mealRelation === 'with_food' ? 'With lunch' : 'Midday dose',
        time: isAfter ? shiftTime(routine.lunch, 15) : routine.lunch,
        theme: 'sky',
        icon: 'sun-high',
        order: 35,
      };

    case 'evening':
      return {
        bucketId: 'evening',
        fridgeCol: 'evening',
        label: 'Evening',
        sublabel: isBefore ? 'Before evening snack' : 'Evening dose',
        time: routine.evening,
        theme: 'coral',
        icon: 'sunset',
        order: 45,
      };

    case 'night':
      if (isBefore) {
        return {
          bucketId: 'night_before',
          fridgeCol: 'night',
          label: 'Before Dinner',
          sublabel: '30 min before dinner',
          time: shiftTime(routine.dinner, -30),
          theme: 'indigo',
          icon: 'moon-star',
          order: 55,
        };
      }
      return {
        bucketId: 'night',
        fridgeCol: 'night',
        label: 'Night',
        sublabel: isAfter ? 'After dinner' : med.mealRelation === 'with_food' ? 'With dinner' : 'Night dose',
        time: isAfter ? shiftTime(routine.dinner, 15) : routine.dinner,
        theme: 'indigo',
        icon: 'moon-star',
        order: 60,
      };

    case 'bedtime':
      return {
        bucketId: 'bedtime',
        fridgeCol: 'bedtime',
        label: 'Bedtime',
        sublabel: 'Right before sleep',
        time: routine.bedtime,
        theme: 'violet',
        icon: 'moon',
        order: 70,
      };

    default:
      return null;
  }
}

/**
 * Build the chronological Daily Timeline for a given dayNumber (1-indexed)
 */
export function buildDailyTimeline(medications, routine = DEFAULT_ROUTINE, dayNumber = 1) {
  const bucketMap = new Map();
  const prnItems = [];

  for (const med of medications) {
    const duration = Math.max(1, Number(med.durationDays) || 7);
    if (dayNumber > duration) continue;

    const slotKeys = ['morning', 'afternoon', 'evening', 'night', 'bedtime'];
    const hasScheduledSlots = slotKeys.some((k) => Number(med.slots?.[k]) > 0);

    if (med.isPRN && !hasScheduledSlots) {
      const prnAmt = Number(med.doseAmount) || (med.form === 'Syrup' || med.form === 'Suspension' ? 5 : 1);
      prnItems.push({
        checkId: `${med.id}__prn`,
        med,
        doseLabel: formatSlotDose(prnAmt, med),
        remainingDays: duration - dayNumber + 1,
      });
      continue;
    }

    for (const slotKey of slotKeys) {
      const amt = Number(med.slots?.[slotKey]) || 0;
      if (amt <= 0) continue;

      const info = resolveSlotTiming(med, slotKey, routine);
      if (!info) continue;

      const key = `${info.bucketId}_${info.time}`;
      if (!bucketMap.has(key)) {
        bucketMap.set(key, {
          key,
          bucketId: info.bucketId,
          label: info.label,
          sublabel: info.sublabel,
          time: info.time,
          time12h: formatTime12h(info.time),
          theme: info.theme,
          icon: info.icon,
          order: info.order,
          items: [],
        });
      }

      bucketMap.get(key).items.push({
        checkId: `${med.id}__${slotKey}`,
        slotKey,
        med,
        amount: amt,
        doseLabel: formatSlotDose(amt, med),
        mealLabel: MEAL_LABELS[med.mealRelation] || 'Any time',
        remainingDays: duration - dayNumber + 1,
      });
    }
  }

  const buckets = Array.from(bucketMap.values()).sort((a, b) => {
    if (a.time !== b.time) return a.time.localeCompare(b.time);
    return a.order - b.order;
  });

  const totalScheduledDoses = buckets.reduce((sum, b) => sum + b.items.length, 0);

  return {
    buckets,
    prnItems,
    totalScheduledDoses,
  };
}

/**
 * Build Fridge Chart columns & rows with exact resolved dose times
 * (Includes Early Morning whenever any medicine is scheduled before breakfast)
 */
export function buildFridgeChartData(medications, routine = DEFAULT_ROUTINE) {
  const slotKeys = ['morning', 'afternoon', 'evening', 'night', 'bedtime'];
  let hasEarlyMorning = false;

  const rows = medications.map((med) => {
    const cols = {
      early_morning: null,
      morning: null,
      afternoon: null,
      evening: null,
      night: null,
      bedtime: null,
    };

    for (const slotKey of slotKeys) {
      const amt = Number(med.slots?.[slotKey]) || 0;
      if (amt <= 0) continue;
      const info = resolveSlotTiming(med, slotKey, routine);
      if (!info) continue;
      if (info.fridgeCol === 'early_morning') hasEarlyMorning = true;
      cols[info.fridgeCol] = {
        doseLabel: formatSlotDose(amt, med),
        time12h: formatTime12h(info.time),
      };
    }

    return { med, cols };
  });

  const columns = [];
  if (hasEarlyMorning) {
    columns.push({ key: 'early_morning', label: 'Early Morning', sub: 'Before breakfast' });
  }
  columns.push(
    { key: 'morning', label: 'Morning', sub: 'Breakfast' },
    { key: 'afternoon', label: 'Afternoon', sub: 'Lunch' },
    { key: 'evening', label: 'Evening', sub: 'Evening' },
    { key: 'night', label: 'Night', sub: 'Dinner' },
    { key: 'bedtime', label: 'Bedtime', sub: 'Before sleep' }
  );

  return { columns, rows };
}

/**
 * Build Multi-Day Plan Matrix (capped at 14 visible days with summary for longer courses)
 */
export function buildMultiDayPlan(medications, startDateStr) {
  if (!medications.length) return { days: [], rows: [], maxDays: 0, truncated: false };

  const startDate = startDateStr ? new Date(startDateStr + 'T00:00:00') : new Date();
  startDate.setHours(0, 0, 0, 0);

  const rawMax = Math.max(...medications.map((m) => Math.max(1, Number(m.durationDays) || 7)));
  const visibleDays = Math.min(rawMax, 14);
  const days = [];

  for (let d = 1; d <= visibleDays; d++) {
    const dt = new Date(startDate);
    dt.setDate(startDate.getDate() + (d - 1));
    days.push({
      dayNumber: d,
      dateObj: dt,
      isoDate: getLocalIsoDate(dt),
      weekday: dt.toLocaleDateString('en-US', { weekday: 'short' }),
      shortDate: dt.toLocaleDateString('en-US', { month: 'short', day: 'numeric' }),
    });
  }

  const rows = medications.map((med) => {
    const duration = Math.max(1, Number(med.durationDays) || 7);
    const activeDosesPerDay = Object.values(med.slots || {}).filter((v) => v > 0).length;
    const isPrnOnly = med.isPRN && activeDosesPerDay === 0;
    const cells = days.map((day) => ({
      dayNumber: day.dayNumber,
      active: day.dayNumber <= duration,
      isLastDay: day.dayNumber === duration,
      doseCount: isPrnOnly ? 'PRN' : `${activeDosesPerDay}×`,
    }));

    return {
      med,
      duration,
      isPrnOnly,
      cells,
    };
  });

  return {
    days,
    rows,
    maxDays: rawMax,
    truncated: rawMax > 14,
  };
}

/**
 * Count scheduled calendar events that will be emitted into .ics
 */
export function countScheduledIcsEvents(medications) {
  const slotKeys = ['morning', 'afternoon', 'evening', 'night', 'bedtime'];
  let count = 0;
  for (const med of medications) {
    for (const k of slotKeys) {
      if (Number(med.slots?.[k]) > 0) count++;
    }
  }
  return count;
}

/**
 * Generate RFC 5545 .ics calendar content with recurring daily reminders
 */
export function generateICS(medications, routine = DEFAULT_ROUTINE, startDateStr = '', metadata = {}) {
  const startDate = startDateStr ? new Date(startDateStr + 'T00:00:00') : new Date();
  const pad = (n) => String(n).padStart(2, '0');
  const formatIcsDate = (date, hhmm) => {
    const [h, m] = hhmm.split(':').map(Number);
    return `${date.getFullYear()}${pad(date.getMonth() + 1)}${pad(date.getDate())}T${pad(h)}${pad(m)}00`;
  };
  const escapeIcs = (str) =>
    String(str || '')
      .replace(/\\/g, '\\\\')
      .replace(/;/g, '\\;')
      .replace(/,/g, '\\,')
      .replace(/\n/g, '\\n');

  const now = new Date();
  const dtStamp = `${now.getUTCFullYear()}${pad(now.getUTCMonth() + 1)}${pad(now.getUTCDate())}T${pad(now.getUTCHours())}${pad(now.getUTCMinutes())}${pad(now.getUTCSeconds())}Z`;

  const lines = [
    'BEGIN:VCALENDAR',
    'VERSION:2.0',
    'PRODID:-//MediLens//Medication Schedule//EN',
    'CALSCALE:GREGORIAN',
    'METHOD:PUBLISH',
    `X-WR-CALNAME:${escapeIcs(metadata.patientName ? `Medication Schedule - ${metadata.patientName}` : 'Medication Schedule (MediLens)')}`,
  ];

  const slotKeys = ['morning', 'afternoon', 'evening', 'night', 'bedtime'];
  for (const med of medications) {
    const duration = Math.min(365, Math.max(1, Number(med.durationDays) || 7));
    for (const slotKey of slotKeys) {
      const amt = Number(med.slots?.[slotKey]) || 0;
      if (amt <= 0) continue;

      const info = resolveSlotTiming(med, slotKey, routine);
      if (!info) continue;

      const startStr = formatIcsDate(startDate, info.time);
      const endStr = formatIcsDate(startDate, shiftTime(info.time, 15));
      const doseLabel = formatSlotDose(amt, med);
      const medTitle = [med.name, med.strength].filter(Boolean).join(' ');
      const mealNote = MEAL_LABELS[med.mealRelation] || 'Any time';
      const descParts = [
        `Dose: ${doseLabel}`,
        `Timing: ${info.label} (${mealNote})`,
        `Duration: ${duration} days`,
      ];
      if (med.notes) descParts.push(`Notes: ${med.notes}`);
      if (metadata.doctorName) descParts.push(`Prescribed by: ${metadata.doctorName}`);

      lines.push(
        'BEGIN:VEVENT',
        `UID:${med.id}-${slotKey}@medilens.local`,
        `DTSTAMP:${dtStamp}`,
        `DTSTART:${startStr}`,
        `DTEND:${endStr}`,
        `RRULE:FREQ=DAILY;COUNT=${duration}`,
        `SUMMARY:${escapeIcs(`Take ${medTitle} (${doseLabel})`)}`,
        `DESCRIPTION:${escapeIcs(descParts.join('\n'))}`,
        'BEGIN:VALARM',
        'TRIGGER:-PT10M',
        'ACTION:DISPLAY',
        `DESCRIPTION:${escapeIcs(`Reminder: Take ${medTitle} — ${doseLabel} (${mealNote})`)}`,
        'END:VALARM',
        'END:VEVENT'
      );
    }
  }

  lines.push('END:VCALENDAR');
  return lines.join('\r\n');
}

/**
 * Generate a clean plain-text schedule for WhatsApp / SMS / Caregiver sharing
 */
export function generatePlainTextSchedule(medications, routine = DEFAULT_ROUTINE, metadata = {}) {
  const timeline = buildDailyTimeline(medications, routine, 1);
  const out = [];

  out.push('MEDICATION SCHEDULE');
  if (metadata.patientName) out.push(`Patient: ${metadata.patientName}`);
  if (metadata.doctorName) out.push(`Doctor: ${metadata.doctorName}`);
  if (metadata.date) out.push(`Prescription Date: ${metadata.date}`);
  out.push('----------------------------------------');

  for (const bucket of timeline.buckets) {
    out.push(`\n${bucket.time12h} — ${bucket.label} (${bucket.sublabel})`);
    for (const item of bucket.items) {
      const name = [item.med.name, item.med.strength].filter(Boolean).join(' ');
      const meal = item.med.mealRelation !== 'any' ? ` • ${item.mealLabel}` : '';
      const dur = ` • ${item.med.durationDays} days`;
      const note = item.med.notes ? ` [${item.med.notes}]` : '';
      out.push(`  • ${name}: ${item.doseLabel}${meal}${dur}${note}`);
    }
  }

  if (timeline.prnItems.length > 0) {
    out.push('\nAS NEEDED (ONLY WHEN SYMPTOMS OCCUR)');
    for (const item of timeline.prnItems) {
      const name = [item.med.name, item.med.strength].filter(Boolean).join(' ');
      const note = item.med.notes ? ` — ${item.med.notes}` : '';
      out.push(`  • ${name}: ${item.doseLabel}${note}`);
    }
  }

  out.push('\n----------------------------------------');
  out.push('Note: Always verify doses against your original prescription.');
  return out.join('\n');
}
