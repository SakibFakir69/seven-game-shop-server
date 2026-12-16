import { IsIn } from 'class-validator';
import { TICKET_STATUSES } from './reply-ticket.dto.js';

export class UpdateTicketStatusDto {
  @IsIn(TICKET_STATUSES)
  status!: (typeof TICKET_STATUSES)[number];
}
