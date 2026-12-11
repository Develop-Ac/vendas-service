import { ApiProperty } from '@nestjs/swagger';
import {
  IsInt,
  IsOptional,
  IsString,
  MaxLength,
  IsArray,
  ArrayNotEmpty,
  IsDefined,
  IsIn,
  IsNotEmpty,
  IsPositive,
  Max,
  Min,
  ValidateNested,
} from 'class-validator';
import { Type } from 'class-transformer';
import { VendaCasadaItemDto } from './add-pecas-cotadas.dto';
import { CANAIS_VENDA } from '../canal-venda';
import type { CanalVenda } from '../canal-venda';

/**
 * Peça encomendada. A tela só deixa digitar o código; descrição e referência ela
 * preenche pela busca do produto e manda aqui, onde são gravadas como vieram.
 */
export class EncomendaPecaItemDto {
  @ApiProperty({
    description: 'Código do produto no Celta. Obrigatório e precisa existir no ERP.',
    example: 2321,
  })
  @IsDefined()
  @Type(() => Number)
  @IsInt()
  @IsPositive()
  pro_codigo!: number;

  @ApiProperty({ description: 'Descrição da peça', example: 'LAN T GOL /86 LE FUME' })
  @IsDefined()
  @IsString()
  @IsNotEmpty()
  @MaxLength(255)
  peca!: string;

  @ApiProperty({ description: 'Referência do produto', required: false, example: '2204' })
  @IsOptional()
  @IsString()
  @MaxLength(60)
  referencia?: string;

  @ApiProperty({ description: 'Quantidade encomendada', example: 12, default: 1 })
  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @IsPositive()
  quantidade?: number;
}

export class CreateVendaCasadaDto {
  @ApiProperty({ description: 'Nome do vendedor', required: false })
  @IsOptional()
  @IsString()
  @MaxLength(255)
  nome_vendedor?: string;

  @ApiProperty({ description: 'Carro', required: false })
  @IsOptional()
  @IsString()
  @MaxLength(255)
  carro?: string;

  @ApiProperty({
    description: 'Lista de peças encomendadas',
    required: true,
    type: [EncomendaPecaItemDto],
  })
  @IsDefined()
  @IsArray()
  @ArrayNotEmpty()
  @ValidateNested({ each: true })
  @Type(() => EncomendaPecaItemDto)
  pecas!: EncomendaPecaItemDto[];

  @ApiProperty({
    description:
      'Lista de peças cotadas (ven_encomenda_pecas_itens_cotados). Opcional e pode vir vazia.',
    required: false,
    type: [VendaCasadaItemDto],
  })
  @IsOptional()
  @IsArray()
  @ValidateNested({ each: true })
  @Type(() => VendaCasadaItemDto)
  pecas_cotadas?: VendaCasadaItemDto[];

  @ApiProperty({ description: 'Ano do carro', example: 2018 })
  @IsDefined()
  @Type(() => Number)
  @IsInt()
  @Min(1900)
  @Max(2100)
  ano!: number;

  @ApiProperty({ description: 'Observação', required: false })
  @IsOptional()
  @IsString()
  observacao?: string;

  @ApiProperty({
    description: 'Canal de venda da encomenda, escolhido pelo vendedor.',
    required: false,
    enum: CANAIS_VENDA,
    example: 'varejo',
  })
  @IsOptional()
  @IsIn(CANAIS_VENDA)
  canal_venda?: CanalVenda;

  @ApiProperty({ description: 'Código do cliente no ERP (precisa existir no ERP)', example: 1234 })
  @IsDefined()
  @Type(() => Number)
  @IsInt()
  @IsPositive()
  cli_codigo!: number;

  @ApiProperty({ description: 'Cliente', required: false })
  @IsOptional()
  @IsString()
  @MaxLength(255)
  cliente?: string;

  @ApiProperty({ description: 'Número', required: false })
  @IsOptional()
  @IsString()
  @MaxLength(50)
  numero?: string;

  @ApiProperty({
    description:
      'Número da ordem de serviço no ERP. Define `oficina`: true quando o STATUS da OS é 1, ' +
      'false em qualquer outro status ou quando não vier.',
    required: false,
    example: 10231,
  })
  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @IsPositive()
  os?: number;
}
