export type CarrierType = 'Slingshot' | 'Outside';

export function isCarrierType(value: unknown): value is CarrierType {
  return value === 'Slingshot' || value === 'Outside';
}

export function carrierTypeLabel(value?: CarrierType | null): string {
  return value || 'Unclassified';
}

export function parseContainerNumbers(value: string): string[] {
  return Array.from(new Set(value.split(/[\s,;]+/).map(number => number.trim().toUpperCase()).filter(Boolean)));
}
