import {
  Injectable,
  Logger,
  OnModuleInit,
  InternalServerErrorException,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { InjectRepository } from '@nestjs/typeorm';
import { DataSource, Repository } from 'typeorm';
import { ethers, Wallet } from 'ethers';
import { PrivyClient } from '@privy-io/node';
import { randomUUID } from 'crypto';

import {
  AdminTransaction,
  AdminTransactionStatus,
} from './admin-transaction.entity';

import * as RemzikIdentityRegistryABI from './abi/RemzikIdentityRegistry.json';
import * as AssetFactoryABI from './abi/AssetFactory.json';
import * as YieldNotaryABI from './abi/YieldNotary.json';
import * as RemzikAssetTokenABI from './abi/RemzikAssetToken.json';
import * as PropertyGovernanceABI from './abi/PropertyGovernance.json';

interface AbiArtifact {
  abi?: ethers.InterfaceAbi;
  bytecode?: string;
}

interface AdminTxExecutionResult {
  record: AdminTransaction;
  receipt: ethers.TransactionReceipt;
}

@Injectable()
export class BlockchainService implements OnModuleInit {
  private readonly logger = new Logger(BlockchainService.name);

  private readonly provider: ethers.JsonRpcProvider;
  private readonly adminWallet: Wallet;
  private readonly adminAddress: string;
  private readonly instanceId = `admin-worker-${process.pid}-${randomUUID().slice(0, 8)}`;

  private readonly registryInterface: ethers.Interface;
  private readonly factoryInterface: ethers.Interface;
  private readonly marketplaceInterface: ethers.Interface;
  private readonly yieldNotaryInterface: ethers.Interface;

  private readonly registryAddress: string;
  private readonly factoryAddress: string;
  private readonly marketplaceAddress: string;
  private readonly yieldNotaryAddress: string;
  private readonly recoveryManagerAddress: string | null;
  private readonly priceOracleAddress: string | null;

  private readonly privy: PrivyClient;
  private readonly chainId: number;

  private readonly treasuryVaultInterface = new ethers.Interface([
    'function deposit(address stablecoin, uint256 amount) external',
    'function previewDeposit(address stablecoin, uint256 amount) view returns (uint256)',
    'function setTokenPriceInStableUnits(uint256 _priceInStableUnits) external',
    'function setStablecoinPriceInUnits(address stablecoin, uint256 _priceInUnits) external',
    'function tokenPriceInStableUnits() view returns (uint256)',
    'event StablecoinDeposited(address indexed investor, bytes32 indexed propertyId, address indexed stablecoin, uint256 amount, uint256 tokensTransferred, uint256 timestamp)',
  ]);

  private readonly erc20Interface = new ethers.Interface([
    'event Transfer(address indexed from, address indexed to, uint256 value)',
    'function decimals() view returns (uint8)',
    'function balanceOf(address account) view returns (uint256)',
    'function allowance(address owner, address spender) view returns (uint256)',
    'function approve(address spender, uint256 amount) external returns (bool)',
  ]);

  constructor(
    private readonly configService: ConfigService,
    private readonly dataSource: DataSource,
    @InjectRepository(AdminTransaction)
    private readonly adminTxRepo: Repository<AdminTransaction>,
  ) {
    const rpcUrl =
      this.configService.get<string>('BLOCKCHAIN_RPC_URL') ||
      this.configService.get<string>('RPC_URL');

    if (!rpcUrl) {
      throw new Error('BLOCKCHAIN_RPC_URL/RPC_URL is not configured.');
    }

    const privateKey = this.configService.get<string>('ADMIN_PRIVATE_KEY');
    if (!privateKey) {
      throw new Error('ADMIN_PRIVATE_KEY is not configured.');
    }

    this.chainId = Number(
      this.configService.get<string>('BLOCKCHAIN_CHAIN_ID') ||
        this.configService.get<string>('CHAIN_ID') ||
        31337,
    );

    if (!Number.isInteger(this.chainId) || this.chainId <= 0) {
      throw new Error(`Invalid CHAIN_ID: ${this.chainId}`);
    }

    const networkName =
      this.configService.get<string>('BLOCKCHAIN_NETWORK_NAME') ||
      `remzik-${this.chainId}`;

    this.provider = new ethers.JsonRpcProvider(
      rpcUrl,
      { name: networkName, chainId: this.chainId },
      { staticNetwork: true },
    );

    this.adminWallet = new ethers.Wallet(privateKey, this.provider);
    this.adminAddress = ethers.getAddress(this.adminWallet.address);

    this.privy = new PrivyClient({
      appId: this.configService.get<string>('PRIVY_APP_ID') || '',
      appSecret: this.configService.get<string>('PRIVY_APP_SECRET') || '',
    });

    const registryAddress = this.configService.get<string>(
      'COMPLIANCE_CONTRACT_ADDRESS',
    );
    const factoryAddress = this.configService.get<string>(
      'ASSET_FACTORY_CONTRACT_ADDRESS',
    );
    const marketplaceAddress = this.configService.get<string>(
      'MARKETPLACE_CONTRACT_ADDRESS',
    );
    const yieldNotaryAddress = this.configService.get<string>(
      'YIELD_NOTARY_ADDRESS',
    );

    if (!registryAddress)
      throw new Error('COMPLIANCE_CONTRACT_ADDRESS is missing.');
    if (!factoryAddress)
      throw new Error('ASSET_FACTORY_CONTRACT_ADDRESS is missing.');
    if (!marketplaceAddress)
      throw new Error('MARKETPLACE_CONTRACT_ADDRESS is missing.');
    if (!yieldNotaryAddress)
      throw new Error('YIELD_NOTARY_ADDRESS is missing.');

    this.registryAddress = this.normalizeAddress(
      registryAddress,
      'COMPLIANCE_CONTRACT_ADDRESS',
    );
    this.factoryAddress = this.normalizeAddress(
      factoryAddress,
      'ASSET_FACTORY_CONTRACT_ADDRESS',
    );
    this.marketplaceAddress = this.normalizeAddress(
      marketplaceAddress,
      'MARKETPLACE_CONTRACT_ADDRESS',
    );
    this.yieldNotaryAddress = this.normalizeAddress(
      yieldNotaryAddress,
      'YIELD_NOTARY_ADDRESS',
    );

    const rawRecovery = this.configService.get<string>(
      'RECOVERY_MANAGER_CONTRACT_ADDRESS',
    );
    this.recoveryManagerAddress = rawRecovery
      ? this.normalizeAddress(rawRecovery, 'RECOVERY_MANAGER_CONTRACT_ADDRESS')
      : null;

    const rawOracle = this.configService.get<string>(
      'PRICE_ORACLE_CONTRACT_ADDRESS',
    );
    this.priceOracleAddress = rawOracle
      ? this.normalizeAddress(rawOracle, 'PRICE_ORACLE_CONTRACT_ADDRESS')
      : null;

    this.registryInterface = new ethers.Interface(
      this.extractAbi(RemzikIdentityRegistryABI as AbiArtifact),
    );
    this.factoryInterface = new ethers.Interface(
      this.extractAbi(AssetFactoryABI as AbiArtifact),
    );
    this.marketplaceInterface = new ethers.Interface([
      'function createListing(string calldata listingId, address token, address paymentToken, uint256 amount, uint256 pricePerUnit) external',
      'function settleTrade(string calldata listingId, address seller, address buyer, uint256 tradePrice) external',
      'function executeOnChainTrade(string calldata listingId, uint256 purchaseAmount) external',
      'function releaseOffChainEscrowTrade(string calldata listingId, address buyer, uint256 tokenAmount) external',
      'function getListing(string calldata listingId) view returns (address seller, address token, address paymentToken, uint256 amount, uint256 pricePerUnit, bool active)',
      'function cancelListing(string calldata listingId) external',
    ]);
    this.yieldNotaryInterface = new ethers.Interface(
      this.extractAbi(YieldNotaryABI as AbiArtifact),
    );
  }

  private extractAbi(artifact: AbiArtifact): ethers.InterfaceAbi {
    return (artifact.abi || artifact) as ethers.InterfaceAbi;
  }

  private formatError(err: unknown): string {
    return err instanceof Error ? err.message : String(err);
  }

  private lockKey(): string {
    return `${this.chainId}:${this.adminAddress.toLowerCase()}`;
  }

  async onModuleInit(): Promise<void> {
    const network = await this.provider.getNetwork();

    if (Number(network.chainId) !== this.chainId) {
      throw new Error(
        `Blockchain chain mismatch. Configured=${this.chainId}, RPC=${network.chainId}`,
      );
    }

    this.logger.log(
      `Blockchain Service initialized. chainId=${this.chainId}, admin=${this.adminAddress}, worker=${this.instanceId}`,
    );
  }

  getChainId(): number {
    return this.chainId;
  }

  getProvider(): ethers.JsonRpcProvider {
    return this.provider;
  }

  getReadOnlyProvider(): ethers.JsonRpcProvider {
    return this.provider;
  }

  getIndexerProvider(): ethers.JsonRpcProvider {
    return this.provider;
  }

  getRegistryAddress(): string {
    return this.registryAddress;
  }

  getFactoryAddress(): string {
    return this.factoryAddress;
  }

  getMarketplaceAddress(): string {
    return this.marketplaceAddress;
  }

  getYieldNotaryAddress(): string {
    return this.yieldNotaryAddress;
  }

  getRecoveryManagerAddress(): string | null {
    return this.recoveryManagerAddress;
  }

  getPriceOracleAddress(): string | null {
    return this.priceOracleAddress;
  }

  getRegistryAbi(): ethers.InterfaceAbi {
    return this.registryInterface.formatJson() as unknown as ethers.InterfaceAbi;
  }

  getFactoryAbi(): ethers.InterfaceAbi {
    return this.factoryInterface.formatJson() as unknown as ethers.InterfaceAbi;
  }

  private normalizeAddress(address: string, fieldName: string): string {
    if (!address || !ethers.isAddress(address)) {
      throw new Error(`Invalid ${fieldName}: ${address}`);
    }
    return ethers.getAddress(address);
  }

  private normalizeTxHash(txHash: string): string {
    const clean = String(txHash || '').trim();
    if (!/^0x[a-fA-F0-9]{64}$/.test(clean)) {
      throw new Error('Invalid blockchain transaction hash.');
    }
    return clean;
  }

  private formatBatchIdToBytes32(batchId: string): string {
    const cleanId = batchId.trim();
    if (cleanId.startsWith('0x') && cleanId.length === 66) {
      return cleanId;
    }
    return ethers.id(cleanId);
  }

  private isAmbiguousBroadcastError(err: unknown): boolean {
    const e = err as {
      code?: string;
      shortMessage?: string;
      message?: string;
      info?: { error?: { message?: string } };
    };
    const msg =
      `${e?.code ?? ''} ${e?.shortMessage ?? ''} ${e?.message ?? ''} ${e?.info?.error?.message ?? ''}`.toLowerCase();
    return (
      msg.includes('timeout') ||
      msg.includes('timed out') ||
      msg.includes('already known') ||
      msg.includes('replacement transaction underpriced') ||
      msg.includes('nonce has already been used') ||
      msg.includes('nonce too low') ||
      msg.includes('server_error') ||
      msg.includes('network_error') ||
      e?.code === 'TIMEOUT' ||
      e?.code === 'NETWORK_ERROR' ||
      e?.code === 'SERVER_ERROR'
    );
  }

  private async resolveGasAndFees(params: {
    target: string;
    data: string;
    value: bigint;
    explicitGasLimit?: bigint;
  }): Promise<{
    gasLimit: bigint;
    maxPriorityFeePerGas: bigint;
    maxFeePerGas: bigint;
  }> {
    let gasLimit = params.explicitGasLimit;
    if (!gasLimit || gasLimit <= 0n) {
      try {
        const estimated = await this.provider.estimateGas({
          from: this.adminAddress,
          to: params.target,
          data: params.data,
          value: params.value,
        });
        gasLimit = (estimated * 120n) / 100n + 10_000n;
      } catch (err: unknown) {
        this.logger.warn(
          `estimateGas failed for ${params.target}, using fallback 300000: ${this.formatError(err)}`,
        );
        gasLimit = 300_000n;
      }
    }

    const feeData = await this.provider.getFeeData();
    const minPriority = ethers.parseUnits('1', 'gwei');
    const maxPriorityFeePerGas =
      feeData.maxPriorityFeePerGas && feeData.maxPriorityFeePerGas > 0n
        ? feeData.maxPriorityFeePerGas
        : minPriority;
    const maxFeePerGas =
      feeData.maxFeePerGas && feeData.maxFeePerGas > 0n
        ? feeData.maxFeePerGas
        : maxPriorityFeePerGas * 2n + minPriority;

    return {
      gasLimit,
      maxPriorityFeePerGas,
      maxFeePerGas:
        maxFeePerGas < maxPriorityFeePerGas
          ? maxPriorityFeePerGas + minPriority
          : maxFeePerGas,
    };
  }

  private async submitAdminTx(params: {
    operationType: string;
    operationKey?: string;
    targetContract: string;
    encodedData: string;
    valueWei?: string | bigint;
    gasLimit?: bigint;
    waitTimeoutMs?: number;
  }): Promise<AdminTxExecutionResult> {
    const target = this.normalizeAddress(
      params.targetContract,
      'targetContract',
    );
    const cleanData = params.encodedData.startsWith('0x')
      ? params.encodedData
      : `0x${params.encodedData}`;
    const value = params.valueWei !== undefined ? BigInt(params.valueWei) : 0n;
    const operationKey =
      params.operationKey?.trim() || `${params.operationType}:${randomUUID()}`;
    const leaseDurationMs = 90_000;

    const record = await this.dataSource.transaction(async (manager) => {
      await manager.query(`SELECT pg_advisory_xact_lock(hashtext($1))`, [
        this.lockKey(),
      ]);

      const repo = manager.getRepository(AdminTransaction);
      let txRow = await repo.findOne({
        where: {
          chainId: this.chainId,
          adminAddress: this.adminAddress,
          operationKey,
        },
      });

      if (txRow?.status === AdminTransactionStatus.CONFIRMED && txRow.txHash) {
        return txRow;
      }

      if (txRow?.status === AdminTransactionStatus.NEEDS_AUDIT) {
        throw new InternalServerErrorException(
          `Admin transaction ${txRow.id} (${operationKey}) is in NEEDS_AUDIT and requires reconciliation.`,
        );
      }

      const now = new Date();
      const leaseExpired =
        !txRow?.leaseExpiresAt || new Date(txRow.leaseExpiresAt) <= now;

      if (
        txRow &&
        (txRow.status === AdminTransactionStatus.SUBMITTED ||
          txRow.status === AdminTransactionStatus.PENDING) &&
        !leaseExpired &&
        txRow.leaseOwner !== this.instanceId
      ) {
        throw new InternalServerErrorException(
          `Admin transaction ${txRow.id} is actively leased by ${txRow.leaseOwner}.`,
        );
      }

      if (!txRow) {
        txRow = repo.create({
          chainId: this.chainId,
          adminAddress: this.adminAddress,
          operationType: params.operationType,
          operationKey,
          targetContract: target,
          encodedData: cleanData,
          valueWei: value.toString(),
          nonce: null,
          signedTxHash: null,
          txHash: null,
          blockNumber: null,
          status: AdminTransactionStatus.CREATED,
          attemptCount: 0,
          leaseEpoch: '1',
          leaseOwner: this.instanceId,
          leaseExpiresAt: new Date(Date.now() + leaseDurationMs),
        });
      } else {
        txRow.leaseEpoch = (BigInt(txRow.leaseEpoch || '0') + 1n).toString();
        txRow.leaseOwner = this.instanceId;
        txRow.leaseExpiresAt = new Date(Date.now() + leaseDurationMs);
      }

      if (txRow.nonce === null || txRow.nonce === undefined) {
        const [chainPending, dbMax] = await Promise.all([
          this.provider.getTransactionCount(this.adminAddress, 'pending'),
          repo
            .createQueryBuilder('t')
            .select('MAX(t.nonce)', 'maxNonce')
            .where('t.chainId = :chainId', { chainId: this.chainId })
            .andWhere('LOWER(t.adminAddress) = LOWER(:adminAddress)', {
              adminAddress: this.adminAddress,
            })
            .andWhere('t.nonce IS NOT NULL')
            .andWhere('t.status IN (:...activeStatuses)', {
              activeStatuses: [
                AdminTransactionStatus.CREATED,
                AdminTransactionStatus.SUBMITTED,
                AdminTransactionStatus.PENDING,
                AdminTransactionStatus.CONFIRMED,
                AdminTransactionStatus.NEEDS_AUDIT,
              ],
            })
            .getRawOne<{ maxNonce: string | number | null }>(),
        ]);

        const dbNext =
          dbMax?.maxNonce !== null && dbMax?.maxNonce !== undefined
            ? Number(dbMax.maxNonce) + 1
            : 0;
        txRow.nonce = Math.max(chainPending, dbNext);
      }

      txRow.attemptCount += 1;
      return repo.save(txRow);
    });

    if (record.status === AdminTransactionStatus.CONFIRMED && record.txHash) {
      const existingReceipt = await this.provider.getTransactionReceipt(
        record.txHash,
      );
      if (existingReceipt) {
        return { record, receipt: existingReceipt };
      }
    }

    const { gasLimit, maxPriorityFeePerGas, maxFeePerGas } =
      await this.resolveGasAndFees({
        target,
        data: cleanData,
        value,
        explicitGasLimit: params.gasLimit,
      });

    const txRequest: ethers.TransactionRequest = {
      type: 2,
      from: this.adminAddress,
      to: target,
      data: cleanData,
      value,
      nonce: record.nonce!,
      chainId: this.chainId,
      gasLimit,
      maxPriorityFeePerGas,
      maxFeePerGas,
    };

    const signedSerialized = await this.adminWallet.signTransaction(txRequest);
    const computedSignedHash = ethers.keccak256(signedSerialized);

    record.signedTxHash = computedSignedHash;
    record.status = AdminTransactionStatus.SUBMITTED;
    record.submittedAt = record.submittedAt ?? new Date();
    record.reconciliationNote = null;
    await this.adminTxRepo.save(record);

    let txResponse: ethers.TransactionResponse | null = null;
    try {
      txResponse = await this.provider.broadcastTransaction(signedSerialized);
      record.txHash = txResponse.hash;
      record.status = AdminTransactionStatus.PENDING;
      record.lastReconciledAt = new Date();
      await this.adminTxRepo.save(record);
    } catch (err: unknown) {
      const errMsg = this.formatError(err);
      this.logger.warn(
        `Broadcast error for ${params.operationType} (nonce=${record.nonce}, hash=${computedSignedHash}): ${errMsg}`,
      );

      const recoveredReceipt = await this.reconcileByHashOrNonce(record);
      if (recoveredReceipt) {
        const refreshed = await this.adminTxRepo.findOneByOrFail({
          id: record.id,
        });
        return { record: refreshed, receipt: recoveredReceipt };
      }

      record.failureReason = errMsg;
      record.lastReconciledAt = new Date();
      if (this.isAmbiguousBroadcastError(err)) {
        record.status = AdminTransactionStatus.NEEDS_AUDIT;
        record.reconciliationNote =
          'Ambiguous broadcast error; held for reconciliation without nonce reset.';
        await this.adminTxRepo.save(record);
      } else {
        record.status = AdminTransactionStatus.FAILED;
        record.leaseOwner = null;
        record.leaseExpiresAt = null;
        record.reconciliationNote =
          'Rejected before mempool acceptance; safe to inspect/retry.';
        await this.adminTxRepo.save(record);
      }

      throw new InternalServerErrorException(
        `Admin transaction failed (${params.operationType}): ${errMsg}`,
      );
    }

    const timeoutMs = params.waitTimeoutMs ?? 120_000;
    let receipt: ethers.TransactionReceipt | null = null;
    try {
      receipt = await txResponse.wait(1, timeoutMs);
    } catch (err: unknown) {
      const errMsg = this.formatError(err);
      const recovered = await this.reconcileByHashOrNonce(record);
      if (recovered) {
        const refreshed = await this.adminTxRepo.findOneByOrFail({
          id: record.id,
        });
        return { record: refreshed, receipt: recovered };
      }

      record.status = AdminTransactionStatus.NEEDS_AUDIT;
      record.failureReason = errMsg;
      record.lastReconciledAt = new Date();
      record.reconciliationNote = 'Receipt wait timed out; tx may still mine.';
      await this.adminTxRepo.save(record);
      throw new InternalServerErrorException(
        `Admin transaction confirmation timed out (${txResponse.hash}): ${errMsg}`,
      );
    }

    if (!receipt || receipt.status !== 1) {
      record.status = AdminTransactionStatus.FAILED;
      record.txHash = receipt?.hash ?? txResponse.hash;
      record.blockNumber = receipt ? String(receipt.blockNumber) : null;
      record.failureReason = 'Transaction reverted on-chain.';
      record.leaseOwner = null;
      record.leaseExpiresAt = null;
      record.lastReconciledAt = new Date();
      await this.adminTxRepo.save(record);
      throw new InternalServerErrorException(
        `Admin transaction reverted: ${txResponse.hash}`,
      );
    }

    record.status = AdminTransactionStatus.CONFIRMED;
    record.txHash = receipt.hash;
    record.blockNumber = String(receipt.blockNumber);
    record.confirmedAt = new Date();
    record.lastReconciledAt = new Date();
    record.leaseOwner = null;
    record.leaseExpiresAt = null;
    record.failureReason = null;
    await this.adminTxRepo.save(record);

    return { record, receipt };
  }

  private async reconcileByHashOrNonce(
    record: AdminTransaction,
  ): Promise<ethers.TransactionReceipt | null> {
    const candidateHash = record.txHash ?? record.signedTxHash;
    if (candidateHash) {
      const receipt = await this.provider.getTransactionReceipt(candidateHash);
      if (receipt) {
        record.txHash = receipt.hash;
        record.blockNumber = String(receipt.blockNumber);
        record.lastReconciledAt = new Date();
        record.leaseOwner = null;
        record.leaseExpiresAt = null;
        if (receipt.status === 1) {
          record.status = AdminTransactionStatus.CONFIRMED;
          record.confirmedAt = new Date();
          record.reconciliationNote =
            'Recovered confirmed receipt during reconciliation.';
          await this.adminTxRepo.save(record);
          return receipt;
        }
        record.status = AdminTransactionStatus.FAILED;
        record.failureReason = 'Transaction reverted on-chain.';
        record.reconciliationNote =
          'Recovered reverted receipt during reconciliation.';
        await this.adminTxRepo.save(record);
      }
    }
    return null;
  }

  async reconcileAdminTransaction(txId: string): Promise<AdminTransaction> {
    const record = await this.adminTxRepo.findOne({ where: { id: txId } });
    if (!record) {
      throw new Error(`AdminTransaction ${txId} not found.`);
    }

    const receipt = await this.reconcileByHashOrNonce(record);
    if (receipt) {
      return this.adminTxRepo.findOneByOrFail({ id: txId });
    }

    const hash = record.txHash ?? record.signedTxHash;
    if (hash) {
      const mempoolTx = await this.provider.getTransaction(hash);
      if (mempoolTx) {
        record.txHash = mempoolTx.hash;
        record.status = AdminTransactionStatus.PENDING;
        record.lastReconciledAt = new Date();
        record.reconciliationNote = 'Found active in mempool.';
        return this.adminTxRepo.save(record);
      }
    }

    if (record.nonce !== null) {
      const latestNonce = await this.provider.getTransactionCount(
        this.adminAddress,
        'latest',
      );
      if (
        record.nonce < latestNonce &&
        record.status === AdminTransactionStatus.NEEDS_AUDIT
      ) {
        record.status = AdminTransactionStatus.REPLACED;
        record.leaseOwner = null;
        record.leaseExpiresAt = null;
        record.lastReconciledAt = new Date();
        record.reconciliationNote = `Nonce ${record.nonce} superseded; chain latest=${latestNonce}.`;
        return this.adminTxRepo.save(record);
      }
    }

    record.lastReconciledAt = new Date();
    return this.adminTxRepo.save(record);
  }

  async buildInvestmentCalldata(params: {
    treasuryVaultAddress: string;
    stablecoinAddress?: string;
    amount: number | string;
    decimals?: number;
  }) {
    const treasuryVaultAddress = this.normalizeAddress(
      params.treasuryVaultAddress,
      'treasuryVaultAddress',
    );
    const stablecoinAddress =
      params.stablecoinAddress ||
      this.configService.get<string>('DEFAULT_STABLECOIN_ADDRESS');
    if (!stablecoinAddress) {
      throw new Error('Stablecoin address is required.');
    }
    const normalizedStablecoin = this.normalizeAddress(
      stablecoinAddress,
      'stablecoinAddress',
    );
    const decimals = params.decimals ?? 6;
    if (!Number.isInteger(decimals) || decimals < 0 || decimals > 36) {
      throw new Error(`Invalid stablecoin decimals: ${decimals}`);
    }
    const amountString = String(params.amount).trim();
    if (!amountString || Number(amountString) <= 0) {
      throw new Error(`Invalid investment amount: ${amountString}`);
    }
    const amountWei = ethers.parseUnits(amountString, decimals);
    const encodedData = this.treasuryVaultInterface.encodeFunctionData(
      'deposit',
      [normalizedStablecoin, amountWei],
    );
    return {
      targetContract: treasuryVaultAddress,
      encodedData,
      valueWei: 0n,
      stablecoinAddress: normalizedStablecoin,
      stablecoinAmountWei: amountWei,
      chainId: this.chainId,
    };
  }

  async previewTreasuryVaultDeposit(
    treasuryVaultAddress: string,
    stablecoinAddress: string,
    amountWei: bigint,
  ): Promise<bigint> {
    const vault = this.normalizeAddress(
      treasuryVaultAddress,
      'treasuryVaultAddress',
    );
    const stablecoin = this.normalizeAddress(
      stablecoinAddress,
      'stablecoinAddress',
    );
    const contract = new ethers.Contract(
      vault,
      this.treasuryVaultInterface,
      this.provider,
    );
    const quoted = (await contract.previewDeposit(stablecoin, amountWei)) as
      | string
      | number
      | bigint;
    return BigInt(quoted);
  }

  async configureTreasuryVaultPrice(params: {
    treasuryVaultAddress: string;
    priceInStableUnits: string | bigint;
    stablecoinAddress?: string;
    operationKey?: string;
  }): Promise<ethers.TransactionReceipt> {
    const vault = this.normalizeAddress(
      params.treasuryVaultAddress,
      'treasuryVaultAddress',
    );
    const price = BigInt(params.priceInStableUnits);
    if (price <= 0n) {
      throw new Error('Vault token price must be greater than zero.');
    }

    if (params.stablecoinAddress) {
      const stablecoin = this.normalizeAddress(
        params.stablecoinAddress,
        'stablecoinAddress',
      );
      const { receipt } = await this.submitAdminTx({
        operationType: 'SET_VAULT_STABLECOIN_PRICE',
        operationKey:
          params.operationKey ??
          `vault-price:${vault}:${stablecoin.toLowerCase()}:${price.toString()}`,
        targetContract: vault,
        encodedData: this.treasuryVaultInterface.encodeFunctionData(
          'setStablecoinPriceInUnits',
          [stablecoin, price],
        ),
      });
      return receipt;
    }

    const { receipt } = await this.submitAdminTx({
      operationType: 'SET_VAULT_PRICE',
      operationKey:
        params.operationKey ?? `vault-price:${vault}:${price.toString()}`,
      targetContract: vault,
      encodedData: this.treasuryVaultInterface.encodeFunctionData(
        'setTokenPriceInStableUnits',
        [price],
      ),
    });
    return receipt;
  }

  async getTokenDecimals(tokenAddress: string): Promise<number> {
    const normalized = this.normalizeAddress(tokenAddress, 'tokenAddress');
    const tokenContract = new ethers.Contract(
      normalized,
      ['function decimals() view returns (uint8)'],
      this.provider,
    );
    return Number(await tokenContract.decimals());
  }

  async getTokenAllowance(
    tokenAddress: string,
    ownerAddress: string,
    spenderAddress: string,
  ): Promise<bigint> {
    const token = this.normalizeAddress(tokenAddress, 'tokenAddress');
    const owner = this.normalizeAddress(ownerAddress, 'ownerAddress');
    const spender = this.normalizeAddress(spenderAddress, 'spenderAddress');
    const tokenContract = new ethers.Contract(
      token,
      [
        'function allowance(address owner, address spender) view returns (uint256)',
      ],
      this.provider,
    );
    return BigInt(
      (await tokenContract.allowance(owner, spender)) as
        | string
        | number
        | bigint,
    );
  }

  async hasInvestorTokenAllowance(params: {
    tokenAddress: string;
    investorAddress: string;
    vaultAddress: string;
    amountWei: bigint;
  }): Promise<boolean> {
    const allowance = await this.getTokenAllowance(
      params.tokenAddress,
      params.investorAddress,
      params.vaultAddress,
    );
    return allowance >= params.amountWei;
  }

  async getTokenBalance(
    tokenAddress: string,
    walletAddress: string,
  ): Promise<bigint> {
    const token = this.normalizeAddress(tokenAddress, 'tokenAddress');
    const wallet = this.normalizeAddress(walletAddress, 'walletAddress');
    const tokenContract = new ethers.Contract(
      token,
      ['function balanceOf(address account) view returns (uint256)'],
      this.provider,
    );
    return BigInt(
      (await tokenContract.balanceOf(wallet)) as string | number | bigint,
    );
  }

  async verifyInvestmentTransaction(params: {
    txHash: string;
    expectedSender: string;
    expectedTarget: string;
    expectedStablecoin: string;
    expectedStablecoinAmountWei: bigint;
    expectedCalldata: string;
    expectedTokenAddress?: string;
    expectedTokenAmountWei?: bigint;
  }) {
    const txHash = this.normalizeTxHash(params.txHash);
    const expectedSender = this.normalizeAddress(
      params.expectedSender,
      'expectedSender',
    );
    const expectedTarget = this.normalizeAddress(
      params.expectedTarget,
      'expectedTarget',
    );
    const expectedStablecoin = this.normalizeAddress(
      params.expectedStablecoin,
      'expectedStablecoin',
    );

    const tx = await this.provider.getTransaction(txHash);
    if (!tx) {
      return {
        success: false,
        status: 'NOT_FOUND' as const,
        reason:
          'Transaction has not reached the configured blockchain RPC yet.',
        txHash,
      };
    }

    const network = await this.provider.getNetwork();
    if (Number(network.chainId) !== this.chainId) {
      throw new Error(
        `Blockchain RPC chain mismatch. Expected ${this.chainId}, got ${network.chainId}`,
      );
    }
    if (tx.from.toLowerCase() !== expectedSender.toLowerCase()) {
      return {
        success: false,
        status: 'INVALID' as const,
        reason: 'Sender mismatch.',
        txHash,
        sender: tx.from,
        target: tx.to || undefined,
      };
    }
    if (!tx.to || tx.to.toLowerCase() !== expectedTarget.toLowerCase()) {
      return {
        success: false,
        status: 'INVALID' as const,
        reason: 'Target mismatch.',
        txHash,
        sender: tx.from,
        target: tx.to || undefined,
      };
    }
    if (tx.value !== 0n) {
      return {
        success: false,
        status: 'INVALID' as const,
        reason: 'Unexpected native value.',
        txHash,
        sender: tx.from,
        target: tx.to,
      };
    }
    if (tx.data.toLowerCase() !== params.expectedCalldata.toLowerCase()) {
      return {
        success: false,
        status: 'INVALID' as const,
        reason: 'Calldata mismatch.',
        txHash,
        sender: tx.from,
        target: tx.to,
      };
    }

    const receipt = await this.provider.getTransactionReceipt(txHash);
    if (!receipt) {
      return {
        success: false,
        status: 'PENDING' as const,
        reason: 'Not mined yet.',
        txHash,
        sender: tx.from,
        target: tx.to,
      };
    }
    if (receipt.status !== 1) {
      return {
        success: false,
        status: 'FAILED' as const,
        reason: 'Transaction reverted.',
        txHash,
        sender: tx.from,
        target: tx.to,
      };
    }

    const decodedDeposit = this.treasuryVaultInterface.decodeFunctionData(
      'deposit',
      tx.data,
    );
    const decodedStablecoin = this.normalizeAddress(
      String(decodedDeposit[0]),
      'decodedStablecoin',
    );
    const decodedAmount = BigInt(decodedDeposit[1] as string | number | bigint);

    if (
      decodedStablecoin.toLowerCase() !== expectedStablecoin.toLowerCase() ||
      decodedAmount !== params.expectedStablecoinAmountWei
    ) {
      return {
        success: false,
        status: 'INVALID' as const,
        reason: 'Deposit params mismatch.',
        txHash,
        sender: tx.from,
        target: tx.to,
        stablecoinAmountWei: decodedAmount,
      };
    }

    let tokensTransferredWei: bigint | undefined;
    for (const log of receipt.logs) {
      if (log.address.toLowerCase() !== expectedTarget.toLowerCase()) continue;
      try {
        const parsed = this.treasuryVaultInterface.parseLog({
          topics: [...log.topics],
          data: log.data,
        });
        if (parsed?.name === 'StablecoinDeposited') {
          tokensTransferredWei = BigInt(
            parsed.args.tokensTransferred as string | number | bigint,
          );
          break;
        }
      } catch {
        // Ignore unrelated logs.
      }
    }

    if (params.expectedTokenAmountWei !== undefined) {
      if (
        tokensTransferredWei === undefined ||
        tokensTransferredWei !== params.expectedTokenAmountWei
      ) {
        return {
          success: false,
          status: 'INVALID' as const,
          reason:
            'Asset token transfer amount does not match the investment intent.',
          txHash,
          sender: tx.from,
          target: tx.to,
          stablecoinAmountWei: decodedAmount,
          tokensTransferredWei,
        };
      }
    }

    return {
      success: true,
      status: 'CONFIRMED' as const,
      txHash,
      sender: tx.from,
      target: tx.to,
      stablecoinAmountWei: decodedAmount,
      tokensTransferredWei,
    };
  }

  async verifyOnChainIntent(params: {
    txHash: string;
    expectedSender: string;
    expectedTarget: string;
    expectedCalldata: string;
    expectedValue?: string | bigint;
  }): Promise<{ success: boolean; reason?: string }> {
    try {
      const txHash = this.normalizeTxHash(params.txHash);
      const tx = await this.provider.getTransaction(txHash);
      if (!tx)
        return { success: false, reason: 'Transaction not found on-chain.' };
      const receipt = await this.provider.getTransactionReceipt(txHash);
      if (!receipt)
        return {
          success: false,
          reason: 'Transaction has not been mined yet.',
        };
      if (receipt.status !== 1)
        return { success: false, reason: 'Transaction reverted on-chain.' };
      if (tx.from.toLowerCase() !== params.expectedSender.toLowerCase())
        return { success: false, reason: 'Sender mismatch.' };
      if (!tx.to || tx.to.toLowerCase() !== params.expectedTarget.toLowerCase())
        return { success: false, reason: 'Target mismatch.' };
      if (tx.data.toLowerCase() !== params.expectedCalldata.toLowerCase())
        return { success: false, reason: 'Calldata mismatch.' };
      if (
        params.expectedValue !== undefined &&
        tx.value !== BigInt(params.expectedValue)
      ) {
        return { success: false, reason: 'Value mismatch.' };
      }
      return { success: true };
    } catch (error: unknown) {
      return { success: false, reason: this.formatError(error) };
    }
  }

  async generateEmbeddedWalletForUser(privyUserId: string): Promise<string> {
    const walletsApi = (
      this.privy as unknown as {
        wallets: () => {
          create: (params: {
            chain_type: string;
            owner: { user_id: string };
          }) => Promise<{ address?: string }>;
        };
      }
    ).wallets();

    const wallet = await walletsApi.create({
      chain_type: 'ethereum',
      owner: { user_id: privyUserId },
    });
    if (!wallet?.address) {
      throw new Error('Privy did not return a valid wallet address.');
    }
    return wallet.address;
  }

  async getWalletIdForUser(_privyUserId: string): Promise<string> {
    throw new Error(
      'getWalletIdForUser() cannot return the backend admin signer. Investor transactions must be signed by the investor Privy wallet.',
    );
  }

  async ensureTokenAllowance(
    tokenAddress: string,
    spenderAddress: string,
    amountWei: bigint,
    approvalKey?: string,
  ): Promise<void> {
    const token = this.normalizeAddress(tokenAddress, 'tokenAddress');
    const spender = this.normalizeAddress(spenderAddress, 'spenderAddress');
    const current = await this.getTokenAllowance(
      token,
      this.adminAddress,
      spender,
    );
    if (current >= amountWei) return;

    const encodedData = this.erc20Interface.encodeFunctionData('approve', [
      spender,
      ethers.MaxUint256,
    ]);
    await this.submitAdminTx({
      operationType: 'TOKEN_APPROVE',
      operationKey: approvalKey ?? `approve:${token}:${spender}`,
      targetContract: token,
      encodedData,
    });
  }

  async executeServerSideTransaction(params: {
    targetContract: string;
    encodedData: string;
    valueWei?: string | bigint;
    operationType?: string;
    operationKey?: string;
  }): Promise<ethers.TransactionReceipt> {
    const { receipt } = await this.submitAdminTx({
      operationType: params.operationType ?? 'SERVER_SIDE_TX',
      operationKey: params.operationKey,
      targetContract: params.targetContract,
      encodedData: params.encodedData,
      valueWei: params.valueWei,
    });
    return receipt;
  }

  async executeWalletRecovery(
    tokenAddress: string,
    oldWallet: string,
    newWallet: string,
    amount: string,
    recoveryRequestId?: string,
  ): Promise<string> {
    const recoveryManagerAddress =
      this.recoveryManagerAddress ||
      this.normalizeAddress(
        this.configService.get<string>('RECOVERY_MANAGER_CONTRACT_ADDRESS') ||
          '',
        'RECOVERY_MANAGER_CONTRACT_ADDRESS',
      );
    const normalizedToken = this.normalizeAddress(tokenAddress, 'tokenAddress');
    const normalizedOldWallet = this.normalizeAddress(oldWallet, 'oldWallet');
    const normalizedNewWallet = this.normalizeAddress(newWallet, 'newWallet');
    if (normalizedOldWallet === normalizedNewWallet) {
      throw new Error('Old wallet and new wallet must be different.');
    }
    const parsedAmount = BigInt(String(amount || '0').trim());
    if (parsedAmount <= 0n)
      throw new Error('Recovery amount must be greater than zero.');

    const iface = new ethers.Interface([
      'function recoverWallet(address tokenAddress, address oldWallet, address newWallet, uint256 amount) external',
    ]);
    const { receipt } = await this.submitAdminTx({
      operationType: 'WALLET_RECOVERY',
      operationKey: recoveryRequestId
        ? `recovery:${recoveryRequestId}`
        : undefined,
      targetContract: recoveryManagerAddress,
      encodedData: iface.encodeFunctionData('recoverWallet', [
        normalizedToken,
        normalizedOldWallet,
        normalizedNewWallet,
        parsedAmount,
      ]),
    });
    return receipt.hash;
  }

  async settleTrade(
    listingId: string,
    _sellerAddress: string,
    buyerAddress: string,
    purchaseAmount: string | bigint,
    tradeId?: string,
  ): Promise<ethers.TransactionReceipt> {
    const normalizedBuyer = this.normalizeAddress(buyerAddress, 'buyerAddress');
    const amountBigInt = BigInt(purchaseAmount);
    if (amountBigInt <= 0n) {
      throw new Error('Settlement purchaseAmount must be greater than zero.');
    }

    const { receipt } = await this.submitAdminTx({
      operationType: 'SETTLE_TRADE',
      operationKey: tradeId
        ? `settle:${tradeId}`
        : `settle:${listingId}:${normalizedBuyer.toLowerCase()}`,
      targetContract: this.marketplaceAddress,
      encodedData: this.marketplaceInterface.encodeFunctionData(
        'releaseOffChainEscrowTrade',
        [listingId, normalizedBuyer, amountBigInt],
      ),
    });

    if (!receipt || receipt.status !== 1) {
      throw new InternalServerErrorException(
        `Settlement transaction reverted for listing ${listingId}.`,
      );
    }

    return receipt;
  }

  async createListingOnChain(
    listingId: string,
    tokenAddress: string,
    paymentToken: string,
    amount: string | bigint,
    pricePerUnit: string | bigint,
  ): Promise<ethers.TransactionReceipt> {
    const { receipt } = await this.submitAdminTx({
      operationType: 'CREATE_LISTING',
      operationKey: `listing:${listingId}`,
      targetContract: this.marketplaceAddress,
      encodedData: this.marketplaceInterface.encodeFunctionData(
        'createListing',
        [
          listingId,
          tokenAddress,
          paymentToken,
          BigInt(amount),
          BigInt(pricePerUnit),
        ],
      ),
    });
    return receipt;
  }

  async executeOnChainTrade(
    listingId: string,
    purchaseAmount: string | bigint,
    tradeId?: string,
  ): Promise<ethers.TransactionReceipt> {
    const { receipt } = await this.submitAdminTx({
      operationType: 'EXECUTE_TRADE',
      operationKey: tradeId ? `trade:${tradeId}` : undefined,
      targetContract: this.marketplaceAddress,
      encodedData: this.marketplaceInterface.encodeFunctionData(
        'executeOnChainTrade',
        [listingId, BigInt(purchaseAmount)],
      ),
    });
    return receipt;
  }

  async isListingActive(listingId: string): Promise<boolean> {
    try {
      const contract = new ethers.Contract(
        this.marketplaceAddress,
        this.marketplaceInterface,
        this.provider,
      );
      const listing = (await contract.getListing(listingId)) as {
        active?: boolean;
        seller?: string;
        [key: number]: unknown;
      };
      const isActive = listing.active ?? listing[5];
      const seller = listing.seller ?? listing[0];
      return Boolean(isActive) && seller !== ethers.ZeroAddress;
    } catch (error: unknown) {
      this.logger.error(
        `Listing verification failed for ${listingId}: ${this.formatError(error)}`,
      );
      return false;
    }
  }

  async verifyApproval(
    tokenAddress: string,
    sellerWallet: string,
    spenderAddress: string,
    requiredAmount: string,
    decimals = 18,
  ): Promise<boolean> {
    const allowance = await this.getTokenAllowance(
      tokenAddress,
      sellerWallet,
      spenderAddress,
    );
    return allowance >= ethers.parseUnits(requiredAmount, decimals);
  }

  async getAllowance(
    tokenAddress: string,
    owner: string,
    spender: string,
  ): Promise<bigint> {
    return this.getTokenAllowance(tokenAddress, owner, spender);
  }

  async getAssetTokenBalance(
    tokenAddress: string,
    walletAddress: string,
  ): Promise<string> {
    return (await this.getTokenBalance(tokenAddress, walletAddress)).toString();
  }

  async ensureFactoryLinked(): Promise<ethers.TransactionReceipt | undefined> {
    const factory = new ethers.Contract(
      this.factoryAddress,
      this.factoryInterface,
      this.provider,
    );
    const tokenDeployer = String(await factory.tokenDeployer());
    const govDeployer = String(await factory.govDeployer());
    const envTokenDeployer = this.configService.get<string>(
      'TOKEN_DEPLOYER_ADDRESS',
    );
    const envGovDeployer = this.configService.get<string>(
      'GOV_DEPLOYER_ADDRESS',
    );
    if (!envTokenDeployer || !envGovDeployer) {
      throw new Error(
        'TOKEN_DEPLOYER_ADDRESS or GOV_DEPLOYER_ADDRESS is missing.',
      );
    }

    if (
      tokenDeployer === ethers.ZeroAddress ||
      govDeployer === ethers.ZeroAddress ||
      tokenDeployer.toLowerCase() !== envTokenDeployer.toLowerCase() ||
      govDeployer.toLowerCase() !== envGovDeployer.toLowerCase()
    ) {
      const { receipt } = await this.submitAdminTx({
        operationType: 'FACTORY_LINK_DEPLOYERS',
        operationKey: `factory-link:${envTokenDeployer.toLowerCase()}:${envGovDeployer.toLowerCase()}`,
        targetContract: this.factoryAddress,
        encodedData: this.factoryInterface.encodeFunctionData('setDeployers', [
          envTokenDeployer,
          envGovDeployer,
        ]),
      });
      return receipt;
    }
    return undefined;
  }

  async deployAssetContract(
    name: string,
    symbol: string,
    supply: string,
    metadataHash: string,
    registryAddress: string,
    propertyId: string,
    deploymentId?: string,
  ) {
    await this.ensureFactoryLinked();

    const tokenBytecode = (RemzikAssetTokenABI as AbiArtifact).bytecode;
    const govBytecode = (PropertyGovernanceABI as AbiArtifact).bytecode;
    if (!tokenBytecode)
      throw new Error('RemzikAssetToken bytecode is missing.');
    if (!govBytecode)
      throw new Error('PropertyGovernance bytecode is missing.');

    const formattedPropertyId = this.formatBatchIdToBytes32(propertyId);
    const govArgs = ethers.AbiCoder.defaultAbiCoder().encode(
      ['address', 'address', 'address', 'address'],
      [
        this.factoryAddress,
        this.adminAddress,
        ethers.ZeroAddress,
        this.adminAddress,
      ],
    );
    const tokenArgs = ethers.AbiCoder.defaultAbiCoder().encode(
      ['string', 'string', 'string', 'address', 'address', 'address'],
      [
        name,
        symbol,
        metadataHash,
        registryAddress,
        this.adminAddress,
        this.factoryAddress,
      ],
    );

    const deployData = this.factoryInterface.encodeFunctionData(
      'deployAssetWithBytecode',
      [
        tokenBytecode,
        tokenArgs,
        govBytecode,
        govArgs,
        name,
        BigInt(supply),
        formattedPropertyId,
        this.adminAddress,
      ],
    );

    const { receipt } = await this.submitAdminTx({
      operationType: 'DEPLOY_ASSET',
      operationKey: deploymentId
        ? `deploy:${deploymentId}`
        : `deploy:${formattedPropertyId}`,
      targetContract: this.factoryAddress,
      encodedData: deployData,
      gasLimit: 5_000_000n,
    });

    let deployedTokenAddress = '';
    let deployedTreasuryAddress = '';
    let deployedGovAddress = '';

    for (const log of receipt.logs) {
      try {
        const parsedLog = this.factoryInterface.parseLog({
          topics: [...log.topics],
          data: log.data,
        });
        if (parsedLog?.name === 'AssetPodDeployed') {
          deployedTokenAddress = String(parsedLog.args.tokenAddress);
          deployedTreasuryAddress = String(parsedLog.args.treasuryAddress);
          deployedGovAddress = String(parsedLog.args.governanceAddress);
          break;
        }
      } catch {
        // Ignore unrelated logs.
      }
    }

    if (
      !deployedGovAddress ||
      !deployedTokenAddress ||
      !deployedTreasuryAddress
    ) {
      throw new Error(
        'AssetPodDeployed event did not provide all deployed addresses.',
      );
    }

    const govInterface = new ethers.Interface([
      'function setToken(address _token) external',
      'function token() view returns (address)',
    ]);
    const govContract = new ethers.Contract(
      deployedGovAddress,
      govInterface,
      this.provider,
    );
    const existingToken = String(await govContract.token());
    if (existingToken === ethers.ZeroAddress) {
      await this.submitAdminTx({
        operationType: 'GOV_LINK_TOKEN',
        operationKey: `gov-link:${deployedGovAddress}:${deployedTokenAddress}`,
        targetContract: deployedGovAddress,
        encodedData: govInterface.encodeFunctionData('setToken', [
          deployedTokenAddress,
        ]),
      });
    }

    return {
      tokenAddress: deployedTokenAddress,
      treasuryAddress: deployedTreasuryAddress,
      governanceAddress: deployedGovAddress,
    };
  }

  async updatePriceBandOnChain(
    tokenAddress: string,
    min: string,
    max: string,
    updateId?: string,
  ): Promise<ethers.TransactionReceipt> {
    const oracle =
      this.priceOracleAddress ||
      this.normalizeAddress(
        this.configService.get<string>('PRICE_ORACLE_CONTRACT_ADDRESS') || '',
        'PRICE_ORACLE_CONTRACT_ADDRESS',
      );
    const token = this.normalizeAddress(tokenAddress, 'tokenAddress');

    const iface = new ethers.Interface([
      'function setPriceBand(address token, uint256 lowerBound, uint256 upperBound) external',
    ]);
    const { receipt } = await this.submitAdminTx({
      operationType: 'UPDATE_PRICE_BAND',
      operationKey: updateId ? `price:${updateId}` : undefined,
      targetContract: oracle,
      encodedData: iface.encodeFunctionData('setPriceBand', [
        token,
        BigInt(min),
        BigInt(max),
      ]),
    });
    return receipt;
  }

  async registerIdentity(
    investorWallet: string,
    status: boolean,
    kycActionId?: string,
  ): Promise<ethers.TransactionReceipt> {
    const wallet = this.normalizeAddress(investorWallet, 'investorWallet');
    const { receipt } = await this.submitAdminTx({
      operationType: 'REGISTER_IDENTITY',
      operationKey: kycActionId ? `kyc:${kycActionId}` : undefined,
      targetContract: this.registryAddress,
      encodedData: this.registryInterface.encodeFunctionData(
        'registerIdentity',
        [wallet, status],
      ),
    });
    return receipt;
  }

  async toggleFreeze(
    investorWallet: string,
    shouldFreeze: boolean,
    actionId?: string,
  ): Promise<ethers.TransactionReceipt> {
    const wallet = this.normalizeAddress(investorWallet, 'investorWallet');
    const { receipt } = await this.submitAdminTx({
      operationType: 'TOGGLE_FREEZE',
      operationKey: actionId ? `freeze:${actionId}` : undefined,
      targetContract: this.registryAddress,
      encodedData: this.registryInterface.encodeFunctionData('toggleFreeze', [
        wallet,
        shouldFreeze,
      ]),
    });
    return receipt;
  }

  async isVerified(investorWallet: string): Promise<boolean> {
    const wallet = this.normalizeAddress(investorWallet, 'investorWallet');
    const contract = new ethers.Contract(
      this.registryAddress,
      this.registryInterface,
      this.provider,
    );
    return Boolean(await contract.isClearToTrade(wallet));
  }

  async ensureWalletWhitelisted(
    walletAddress: string,
  ): Promise<ethers.TransactionReceipt | undefined> {
    const wallet = this.normalizeAddress(walletAddress, 'walletAddress');
    const isClear = await this.isVerified(wallet);
    if (!isClear) {
      this.logger.warn(`Wallet ${wallet} is not whitelisted.`);
      const receipt = await this.registerIdentity(
        wallet,
        true,
        `whitelist:${wallet}`,
      );
      this.logger.log(`Wallet ${wallet} registered on-chain: ${receipt.hash}`);
      return receipt;
    }
    return undefined;
  }

  async transferFromTreasuryVault(
    tokenAddress: string,
    treasuryAddress: string,
    to: string,
    amountUnits: string,
    decimals = 18,
    distributionId?: string,
  ): Promise<ethers.TransactionReceipt> {
    const token = this.normalizeAddress(tokenAddress, 'tokenAddress');
    const treasury = this.normalizeAddress(treasuryAddress, 'treasuryAddress');
    const recipient = this.normalizeAddress(to, 'recipient');

    const tokenContract = new ethers.Contract(
      token,
      [
        'function balanceOf(address account) view returns (uint256)',
        'function paused() view returns (bool)',
      ],
      this.provider,
    );
    const isPaused = Boolean(await tokenContract.paused().catch(() => false));
    if (isPaused) throw new Error('Asset token is paused.');

    const parsedAmount = ethers.parseUnits(amountUnits, decimals);
    const vaultBalance = BigInt(
      (await tokenContract.balanceOf(treasury)) as string | number | bigint,
    );
    if (vaultBalance < parsedAmount) {
      throw new Error(
        `TreasuryVault balance insufficient. Required=${parsedAmount}, available=${vaultBalance}`,
      );
    }

    const vaultInterface = new ethers.Interface([
      'function releaseTokens(address token, address to, uint256 amount) external',
    ]);
    const { receipt } = await this.submitAdminTx({
      operationType: 'TREASURY_RELEASE',
      operationKey: distributionId ? `release:${distributionId}` : undefined,
      targetContract: treasury,
      encodedData: vaultInterface.encodeFunctionData('releaseTokens', [
        token,
        recipient,
        parsedAmount,
      ]),
    });
    return receipt;
  }

  async recordYieldOnChain(
    batchId: string,
    propertyAddress: string,
    totalNetYieldWei: string,
  ): Promise<ethers.TransactionReceipt> {
    const hashedBatchId = this.formatBatchIdToBytes32(batchId);
    const { receipt } = await this.submitAdminTx({
      operationType: 'RECORD_YIELD',
      operationKey: `yield:${hashedBatchId}`,
      targetContract: this.yieldNotaryAddress,
      encodedData: this.yieldNotaryInterface.encodeFunctionData('recordYield', [
        hashedBatchId,
        propertyAddress,
        BigInt(totalNetYieldWei),
      ]),
    });
    return receipt;
  }

  async recordYieldWithMerkleOnChain(
    batchId: string,
    propertyAddress: string,
    merkleRoot: string,
    totalOnChainAmountWei: string,
  ): Promise<ethers.TransactionReceipt> {
    const hashedBatchId = this.formatBatchIdToBytes32(batchId);
    const { receipt } = await this.submitAdminTx({
      operationType: 'RECORD_YIELD_MERKLE',
      operationKey: `yield-merkle:${hashedBatchId}:${merkleRoot}`,
      targetContract: this.yieldNotaryAddress,
      encodedData: this.yieldNotaryInterface.encodeFunctionData(
        'recordYieldWithMerkle',
        [
          hashedBatchId,
          propertyAddress,
          merkleRoot,
          BigInt(totalOnChainAmountWei),
        ],
      ),
      gasLimit: 300_000n,
    });
    return receipt;
  }

  async createProposalOnChain(
    governanceAddress: string,
    description: string,
    duration: number,
    proposalKey?: string,
  ): Promise<ethers.TransactionReceipt> {
    const governance = this.normalizeAddress(
      governanceAddress,
      'governanceAddress',
    );
    const cleanDescription = String(description || '').trim();
    const numericDuration = Number(duration);
    if (!cleanDescription) throw new Error('Proposal description is required.');
    if (!Number.isFinite(numericDuration) || numericDuration <= 0) {
      throw new Error('Proposal duration must be greater than zero.');
    }

    const govInterface = new ethers.Interface([
      'function createProposal(string memory _description, uint256 _duration) external',
    ]);
    const { receipt } = await this.submitAdminTx({
      operationType: 'CREATE_PROPOSAL',
      operationKey: proposalKey,
      targetContract: governance,
      encodedData: govInterface.encodeFunctionData('createProposal', [
        cleanDescription,
        Math.floor(numericDuration),
      ]),
    });
    return receipt;
  }

  async executeProposalOnChain(
    governanceAddress: string,
    proposalId: number,
  ): Promise<ethers.TransactionReceipt> {
    const governance = this.normalizeAddress(
      governanceAddress,
      'governanceAddress',
    );
    const numericProposalId = Number(proposalId);
    if (!Number.isInteger(numericProposalId) || numericProposalId <= 0) {
      throw new Error(`Invalid proposal ID: ${proposalId}`);
    }

    const govInterface = new ethers.Interface([
      'function executeProposal(uint256 _proposalId) external',
    ]);
    const { receipt } = await this.submitAdminTx({
      operationType: 'EXECUTE_PROPOSAL',
      operationKey: `exec-proposal:${governance}:${numericProposalId}`,
      targetContract: governance,
      encodedData: govInterface.encodeFunctionData('executeProposal', [
        numericProposalId,
      ]),
    });
    return receipt;
  }

  async getProposalStatus(governanceAddress: string, proposalId: number) {
    const governance = this.normalizeAddress(
      governanceAddress,
      'governanceAddress',
    );
    const numericProposalId = Number(proposalId);
    if (!Number.isInteger(numericProposalId) || numericProposalId <= 0) {
      throw new Error(`Invalid proposal ID: ${proposalId}`);
    }
    const contract = new ethers.Contract(
      governance,
      [
        'function proposals(uint256) view returns (string description, uint256 voteYes, uint256 voteNo, uint256 deadline, bool executed, bool exists)',
      ],
      this.provider,
    );
    return contract.proposals(numericProposalId) as Promise<unknown>;
  }

  async triggerLiquidationOnChain(
    governanceAddress: string,
    liquidationId?: string,
  ): Promise<
    | ethers.TransactionReceipt
    | { alreadyLiquidated: true; governanceAddress: string }
  > {
    const governance = this.normalizeAddress(
      governanceAddress,
      'governanceAddress',
    );
    const govInterface = new ethers.Interface([
      'function emergencyLiquidate() external',
    ]);

    try {
      const { receipt } = await this.submitAdminTx({
        operationType: 'EMERGENCY_LIQUIDATE',
        operationKey: liquidationId
          ? `liquidate:${liquidationId}`
          : `liquidate:${governance}`,
        targetContract: governance,
        encodedData: govInterface.encodeFunctionData('emergencyLiquidate', []),
      });
      return receipt;
    } catch (error: unknown) {
      const errObj = error as {
        message?: string;
        data?: string;
        info?: { error?: { data?: string } };
      };
      if (
        errObj.message?.includes('EnforcedPause') ||
        errObj.data === '0xd93c0665' ||
        errObj.info?.error?.data === '0xd93c0665'
      ) {
        this.logger.warn(
          `Governance contract ${governance} appears to already be paused/liquidated.`,
        );
        return { alreadyLiquidated: true, governanceAddress: governance };
      }
      throw error;
    }
  }

  async updatePriceBand(
    tokenAddress: string,
    min: string,
    max: string,
    updateId?: string,
  ) {
    return this.updatePriceBandOnChain(tokenAddress, min, max, updateId);
  }

  async getTransactionReceipt(
    txHash: string,
  ): Promise<ethers.TransactionReceipt | null> {
    const cleanHash = this.normalizeTxHash(txHash);
    return this.provider.getTransactionReceipt(cleanHash);
  }

  async getPriceBand(
    tokenAddress: string,
  ): Promise<{ min: bigint; max: bigint }> {
    const oracleAddress =
      this.priceOracleAddress ||
      this.configService.get<string>('PRICE_ORACLE_CONTRACT_ADDRESS') ||
      '';
    if (!oracleAddress || !ethers.isAddress(oracleAddress)) {
      return { min: 0n, max: 0n };
    }

    const normalizedOracle = this.normalizeAddress(
      oracleAddress,
      'PRICE_ORACLE_CONTRACT_ADDRESS',
    );
    const normalizedToken = this.normalizeAddress(tokenAddress, 'tokenAddress');

    try {
      const contract = new ethers.Contract(
        normalizedOracle,
        [
          'function getPriceBand(address token) external view returns (uint256, uint256)',
        ],
        this.provider,
      );
      const [min, max] = (await contract.getPriceBand(normalizedToken)) as [
        unknown,
        unknown,
      ];
      return {
        min: BigInt(min as string | number | bigint),
        max: BigInt(max as string | number | bigint),
      };
    } catch (error: unknown) {
      this.logger.warn(
        `Oracle getPriceBand unavailable for ${normalizedToken}: ${this.formatError(error)}`,
      );
      return { min: 0n, max: 0n };
    }
  }
}
