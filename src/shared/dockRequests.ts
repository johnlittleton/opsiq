export type DockRequestStatus = 'pending' | 'approved' | 'denied' | 'closed';

export interface DockRequestMessage {
  id: number;
  requestId: number;
  senderName: string;
  text: string;
  createdAt: string;
}

export interface DockRequest {
  id: number;
  doorId: number;
  containerNumber: string;
  type: 'Inbound' | 'Outbound';
  deliveryTime: string;
  status: DockRequestStatus;
  createdBy: string;
  createdAt: string;
  approvedBy: string | null;
  approvedAt: string | null;
  deniedBy: string | null;
  deniedAt: string | null;
  appointmentId: number | null;
  appointmentConfirmation: string | null;
  messages: DockRequestMessage[];
}

export function isActiveDockRequest(request: DockRequest): boolean {
  return request.status === 'pending' || request.status === 'approved';
}

export interface DockRequestAppointmentContact {
  company: string;
  contactName: string;
  contactPhone: string;
}

export interface DockRequestAppointmentInput extends DockRequestAppointmentContact {
  appointmentDate: string;
  appointmentTime: string;
  type: 'Inbound' | 'Outbound';
  doorId: number;
  pickupNumber: string;
  notes: string;
}

export interface DockRequestAppointment extends Record<string, unknown> {
  id: number;
  confirmationNumber: string;
}
