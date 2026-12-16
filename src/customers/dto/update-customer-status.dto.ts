import { IsIn, IsOptional, IsString, MaxLength } from 'class-validator';

export const CUSTOMER_STATUSES = ['active', 'suspended'] as const;

export class UpdateCustomerStatusDto {
  @IsIn(CUSTOMER_STATUSES)
  status!: (typeof CUSTOMER_STATUSES)[number];

  @IsOptional()
  @IsString()
  @MaxLength(500)
  reason?: string;
}
