/*
- Copyright (c) 2026 picoflow.io
- This software is proprietary and confidential. Unauthorized copying, distribution
- or modification of this file, via any medium, is strictly prohibited.
 */
import { ApiProperty } from '@nestjs/swagger';

export class ApiConfigDto {
  @ApiProperty({
    minLength: 1,
    description: 'file name for source file',
    example: 'hotel.pdf',
    required: true,
  })
  fileName: string;
}

export class ApiRunBodyDto {
  @ApiProperty({ example: 'Hi', required: false })
  message?: string;

  @ApiProperty({ example: 'HotelLanggraph', required: false })
  graphName?: string;

  @ApiProperty({
    minLength: 1,
    description: 'First user message to AI',
    example: 'Hi',
    required: false,
  })
  userMessage?: string;

  @ApiProperty({
    minLength: 1,
    description: 'Name of the Flow',
    example: 'HotelFlow',
    required: true,
  })
  flowName?: string;

  @ApiProperty({
    minLength: 1,
    description: 'Configuration JSON',
    example: {
      fileName: '<optional additional config>',
    },
    required: false,
  })
  config?: ApiConfigDto | Record<string, unknown>;

  @ApiProperty({
    description: 'Optional checkpoint ID to resume or time-travel/fork from',
    required: false,
  })
  checkpointId?: string;
}

export class ApiForkCheckpointBodyDto {
  @ApiProperty({
    description: 'When true, creates a new isolated session from the checkpoint',
    required: false,
    example: true,
  })
  newSession?: boolean;
}

export class ApiUpdateCheckpointStateBodyDto {
  @ApiProperty({ required: false, description: 'Optional historical checkpoint ID to branch from' })
  checkpointId?: string;

  @ApiProperty({ required: false, description: 'Optional step attribution recorded in metadata' })
  asStep?: string;

  @ApiProperty({ required: false, nullable: true, description: 'Optional durable cursor step override' })
  currentStep?: string | null;

  @ApiProperty({ required: false, description: 'Persistent flow context fields to merge' })
  context?: Record<string, unknown>;

  @ApiProperty({ required: false, description: 'Persistent step state patches keyed by step ID' })
  stepState?: Record<string, Record<string, unknown>>;
}

export class ApiEndResponseDto {
  @ApiProperty({ example: true })
  success!: boolean;

  @ApiProperty({ example: 'af88a392-52d2-4cb4-8653-3a2da66bd28e' })
  session!: string;

  @ApiProperty({ required: false })
  message?: string;
}

export class ApiRunResponseDto {
  @ApiProperty({ enum: ['approval_pending', 'expired'], required: false })
  status?: 'approval_pending' | 'expired';

  @ApiProperty({
    description: 'If AI call is good',
    example: true,
    required: true,
  })
  success: boolean;

  @ApiProperty({
    description:
      'If AI call is completed, conversational will take many trips to complete',
    example: true,
    required: true,
  })
  completed: boolean;

  @ApiProperty({
    description: 'resulting AI response',
    example:
      "Hello! I can help you compare the current day temperatures of two cities. Please enter the names of two cities you'd like to compare.",
    required: true,
  })
  message: string;

  @ApiProperty({
    description: 'Session ID created for traceability',
    example: '6870216993a135e7deb762c7',
    required: true,
  })
  session: string;
}

export class ApiRunResponse400Dto {
  @ApiProperty({
    description: 'If AI call is good',
    example: false,
    required: true,
  })
  success: boolean;

  @ApiProperty({
    description:
      'If AI call is completed, conversational will take many trips to complete',
    example: true,
    required: true,
  })
  completed: boolean;

  @ApiProperty({
    description: 'resulting AI response',
    example: "FlowClass  'DemoFlow' not registered.",
    required: true,
  })
  message: string;
}

export class ApiDeleteSessionResponseDto {
  @ApiProperty({
    description: 'Whether the session document was deleted successfully',
    example: true,
    required: true,
  })
  success: boolean;

  @ApiProperty({
    description: 'Deleted session identifier',
    example: '6870297e35bb57550b61d672',
    required: true,
  })
  session: string;
}

export class ApiDeleteSessionResponse400Dto {
  @ApiProperty({
    description: 'Whether the session document was deleted successfully',
    example: false,
    required: true,
  })
  success: boolean;

  @ApiProperty({
    description: 'Session deletion error',
    example: 'Delete session 6870297e35bb57550b61d672 failed',
    required: true,
  })
  message: string;

  session: string;
}
