import { ApiPropertyOptional } from '@nestjs/swagger';
import { IsIn, IsInt, IsNumber, Max, Min, ValidateIf } from 'class-validator';

export class EditPlayerDto {
  @ApiPropertyOptional({ minimum: 1, maximum: 99 })
  @ValidateIf((_object, value) => value !== undefined)
  @IsInt()
  @Min(1)
  @Max(99)
  squadNumber?: number;

  @ApiPropertyOptional({ enum: ['LEFT', 'RIGHT', 'BOTH'] })
  @ValidateIf((_object, value) => value !== undefined)
  @IsIn(['LEFT', 'RIGHT', 'BOTH'])
  preferredFoot?: 'LEFT' | 'RIGHT' | 'BOTH';

  @ApiPropertyOptional({ description: 'Chiều cao (cm)', minimum: 1, maximum: 999.99 })
  @ValidateIf((_object, value) => value !== undefined)
  @IsNumber({ maxDecimalPlaces: 2 })
  @Min(1)
  @Max(999.99)
  height?: number;

  @ApiPropertyOptional({ description: 'Cân nặng (kg)', minimum: 1, maximum: 999.99 })
  @ValidateIf((_object, value) => value !== undefined)
  @IsNumber({ maxDecimalPlaces: 2 })
  @Min(1)
  @Max(999.99)
  weight?: number;
}
