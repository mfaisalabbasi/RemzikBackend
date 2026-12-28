import { Injectable, Logger } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { DataSource, Repository } from 'typeorm';
import { ethers, Interface, LogDescription } from 'ethers';
import { IdentityEventHandler } from './handlers/identity.handler';
import { AssetEventHandler } from './handlers/asset.handler';
import { InvestmentHandler } from './handlers/investment.handler';
import { GovernanceHandler } from './handlers/governance.handler';
import { MarketplaceHandler } from './handlers/marketplace.handler';
import { YieldHandler } from './handlers/yield.handler';
import { ChainTrackedContract } from '../entities/chain-tracked-contract.entity';
import { ChainTokenTransfer } from '../entities/chain-token-transfer.entity';
import { ChainWalletRecovery } from '../entities/chain-wallet-recovery.entity';
import { ChainMarketplaceListing } from '../entities/chain-marketplace-listing.entity';
import { SecondaryMarketListing } from '../../secondary-market/listing/listing.entity';

const UUID_REGEX =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const BYTES32_REGEX = /^0x[0-9a-f]{64}$/i;

const IDENTITY_REGISTRY_ABI = [
  'event IdentityUpdated(address indexed investor, bool isVerified, address indexed authorizedBy)',
  'event IdentityFreezeToggled(address indexed investor, bool isFrozen, address indexed authorizedBy)',
];

const ASSET_FACTORY_ABI = [
  'event AssetPodDeployed(address indexed tokenAddress, address indexed treasuryAddress, address indexed governanceAddress, string name)',
];

const TREASURY_OR_TOKEN_ABI = [
  'event TokensReleased(address indexed token, address indexed recipient, uint256 amount)',
  'event StablecoinDeposited(address indexed buyer, uint256 indexed propertyId, address indexed stablecoin, uint256 stablecoinAmount, uint256 tokensTransferred, uint256 timestamp)',
  'event Transfer(address indexed from, address indexed to, uint256 value)',
];

const PROPERTY_GOVERNANCE_ABI = [
  'event ProposalCreated(uint256 indexed proposalId, string description, uint256 deadline)',
  'event Voted(uint256 indexed proposalId, address voter, bool support, uint256 weight)',
  'event ProposalExecuted(uint256 indexed proposalId, string action)',
  'event LiquidationActivated(address indexed tokenAddress)',
];

const MARKETPLACE_ABI = [
  'event ListingCreated(string indexed listingId, address indexed seller, address token, address paymentToken, uint256 amount, uint256 pricePerUnit)',
  'event ListingCancelled(string indexed listingId, address indexed seller)',
  'event TradeExecuted(string indexed listingId, address indexed seller, address indexed buyer, address paymentToken, uint256 paymentAmount, uint256 tokenAmount)',
];

const YIELD_NOTARY_ABI = [
  'event YieldRecorded(bytes32 indexed batchId, address indexed property, uint256 amount, uint256 timestamp)',
  'event YieldBatchMerkleRecorded(bytes32 indexed batchId, address indexed property, bytes32 merkleRoot, uint256 totalAmount, uint256 timestamp)',
  'event YieldClaimed(bytes32 indexed batchId, address indexed account, uint256 amount, uint256 timestamp)',
];

const RECOVERY_MANAGER_ABI = [
  'event WalletRecovered(address indexed oldWallet, address indexed newWallet, address indexed tokenAddress, uint256 amount, uint256 timestamp)',
];

const PRICE_ORACLE_ABI = [
  'event BandUpdated(address indexed token, uint256 lowerBound, uint256 upperBound, uint256 timestamp)',
];

@Injectable()
export class IndexerRouter {
  private readonly logger = new Logger(IndexerRouter.name);

  private readonly identityInterface = new Interface(IDENTITY_REGISTRY_ABI);
  private readonly assetFactoryInterface = new Interface(ASSET_FACTORY_ABI);
  private readonly treasuryOrTokenInterface = new Interface(
    TREASURY_OR_TOKEN_ABI,
  );
  private readonly governanceInterface = new Interface(PROPERTY_GOVERNANCE_ABI);
  private readonly marketplaceInterface = new Interface(MARKETPLACE_ABI);
  private readonly yieldNotaryInterface = new Interface(YIELD_NOTARY_ABI);
  private readonly recoveryManagerInterface = new Interface(
    RECOVERY_MANAGER_ABI,
  );
  private readonly priceOracleInterface = new Interface(PRICE_ORACLE_ABI);

  private readonly allInterfaces = [
    { name: 'IdentityRegistry', iface: this.identityInterface },
    { name: 'AssetFactory', iface: this.assetFactoryInterface },
    { name: 'TreasuryOrToken', iface: this.treasuryOrTokenInterface },
    { name: 'PropertyGovernance', iface: this.governanceInterface },
    { name: 'Marketplace', iface: this.marketplaceInterface },
    { name: 'YieldNotary', iface: this.yieldNotaryInterface },
    { name: 'RecoveryManager', iface: this.recoveryManagerInterface },
    { name: 'PriceOracle', iface: this.priceOracleInterface },
  ];

  constructor(
    private readonly dataSource: DataSource,
    private readonly identityHandler: IdentityEventHandler,
    private readonly assetHandler: AssetEventHandler,
    private readonly investmentHandler: InvestmentHandler,
    private readonly governanceHandler: GovernanceHandler,
    private readonly marketplaceHandler: MarketplaceHandler,
    private readonly yieldHandler: YieldHandler,
    @InjectRepository(ChainTrackedContract)
    private readonly trackedContractRepo: Repository<ChainTrackedContract>,
    @InjectRepository(ChainTokenTransfer)
    private readonly transferRepo: Repository<ChainTokenTransfer>,
    @InjectRepository(ChainWalletRecovery)
    private readonly recoveryRepo: Repository<ChainWalletRecovery>,
    @InjectRepository(ChainMarketplaceListing)
    private readonly listingRepo: Repository<ChainMarketplaceListing>,
  ) {}

  private formatError(err: unknown): string {
    return err instanceof Error ? err.message : String(err);
  }

  private normalizeTxHash(txHash: string): string {
    return String(txHash || '')
      .trim()
      .toLowerCase();
  }

  private extractListingId(raw: unknown): string {
    if (typeof raw === 'string') return raw.trim();
    if (raw && typeof raw === 'object' && 'hash' in raw) {
      return String((raw as { hash?: unknown }).hash ?? '')
        .trim()
        .toLowerCase();
    }
    return '';
  }

  private async resolveCanonicalListingId(
    rawId: string,
    txHash?: string,
  ): Promise<string> {
    const clean = String(rawId || '').trim();
    if (!clean) return '';
    if (UUID_REGEX.test(clean)) return clean;

    const projection = await this.listingRepo.findOne({
      where: [
        { listingId: clean },
        ...(txHash ? [{ lastTxHash: txHash }] : []),
      ],
    });
    if (projection?.listingId && UUID_REGEX.test(projection.listingId)) {
      return projection.listingId;
    }

    if (BYTES32_REGEX.test(clean)) {
      const targetHash = clean.toLowerCase();
      try {
        const rows = await this.dataSource
          .getRepository(SecondaryMarketListing)
          .createQueryBuilder('listing')
          .select(['listing.id'])
          .orderBy('listing.createdAt', 'DESC')
          .take(2000)
          .getMany();
        const match = rows.find(
          (r) => ethers.id(r.id).toLowerCase() === targetHash,
        );
        if (match) return match.id;
      } catch {
        // Keep topic hash fallback if Web2 table is unavailable
      }
    }

    return clean;
  }

  private normalizeAddr(addr: string): string {
    return String(addr || '')
      .trim()
      .toLowerCase();
  }

  private async upsertTrackedContract(
    chainId: number,
    address: string,
    contractType: string,
    label: string,
  ): Promise<void> {
    if (!ethers.isAddress(address)) return;
    const lower = address.toLowerCase();
    const existing = await this.trackedContractRepo.findOne({
      where: { chainId, address: lower },
    });
    if (!existing) {
      await this.trackedContractRepo.save(
        this.trackedContractRepo.create({
          chainId,
          address: lower,
          contractType,
          label,
          source: 'factory_event',
          isActive: true,
        }),
      );
    }
  }

  private async upsertListingProjection(params: {
    chainId: number;
    listingId: string;
    canonicalListingId: string;
    lastEventType: string;
    txHash: string;
    blockNumber: number;
    seller?: string;
    tokenAddress?: string;
    amountRaw?: bigint | string;
    pricePerUnitRaw?: bigint | string;
  }): Promise<void> {
    if (!params.canonicalListingId) return;
    const existing = await this.listingRepo.findOne({
      where: [
        { chainId: params.chainId, listingId: params.canonicalListingId },
        { chainId: params.chainId, listingId: params.listingId },
      ],
    });
    const row =
      existing ??
      this.listingRepo.create({
        chainId: params.chainId,
        listingId: params.canonicalListingId,
      });

    row.listingId = params.canonicalListingId;
    if (params.seller) row.seller = this.normalizeAddr(params.seller);
    if (params.tokenAddress) {
      row.tokenAddress = this.normalizeAddr(params.tokenAddress);
    }
    if (params.amountRaw !== undefined && !row.initialAmountRaw) {
      row.initialAmountRaw = BigInt(params.amountRaw).toString();
    }
    if (params.pricePerUnitRaw !== undefined) {
      row.pricePerUnitRaw = BigInt(params.pricePerUnitRaw).toString();
    }
    row.lastEventType = params.lastEventType;
    row.lastTxHash = params.txHash;
    row.lastBlockNumber = String(params.blockNumber);
    await this.listingRepo.save(row);
  }

  async routeEvent(
    contractAddress: string,
    topics: string[],
    data: string,
    txHash: string,
    blockNumber: number = 0,
    logIndex: number = 0,
    chainId: number = 31337,
  ): Promise<string> {
    const normalizedTx = this.normalizeTxHash(txHash);
    try {
      const identityParsed = this.parseLog(
        this.identityInterface,
        topics,
        data,
      );
      if (identityParsed) {
        switch (identityParsed.name) {
          case 'IdentityUpdated':
            await this.identityHandler.handleIdentityUpdated(
              String(identityParsed.args['investor']),
              Boolean(identityParsed.args['isVerified']),
              normalizedTx,
            );
            return 'IdentityUpdated';
          case 'IdentityFreezeToggled':
            await this.identityHandler.handleIdentityFreezeToggled(
              String(identityParsed.args['investor']),
              Boolean(identityParsed.args['isFrozen']),
              normalizedTx,
            );
            return 'IdentityFreezeToggled';
        }
      }

      const assetParsed = this.parseLog(
        this.assetFactoryInterface,
        topics,
        data,
      );
      if (assetParsed?.name === 'AssetPodDeployed') {
        const tokenAddress = String(assetParsed.args['tokenAddress']);
        const treasuryAddress = String(assetParsed.args['treasuryAddress']);
        const governanceAddress = String(assetParsed.args['governanceAddress']);
        const name = String(assetParsed.args['name']);

        await this.upsertTrackedContract(
          chainId,
          tokenAddress,
          'AssetToken',
          name,
        );
        await this.upsertTrackedContract(
          chainId,
          treasuryAddress,
          'TreasuryVault',
          `${name} Treasury`,
        );
        await this.upsertTrackedContract(
          chainId,
          governanceAddress,
          'PropertyGovernance',
          `${name} Governance`,
        );

        await this.assetHandler.handleAssetPodDeployed(
          tokenAddress,
          treasuryAddress,
          governanceAddress,
          name,
          normalizedTx,
        );
        return 'AssetPodDeployed';
      }

      const treasuryParsed = this.parseLog(
        this.treasuryOrTokenInterface,
        topics,
        data,
      );
      if (treasuryParsed) {
        switch (treasuryParsed.name) {
          case 'TokensReleased':
            try {
              await this.investmentHandler.handleEvent({
                tokenAddress: String(treasuryParsed.args['token']),
                treasuryAddress: contractAddress,
                recipientWallet: String(treasuryParsed.args['recipient']),
                amountUnits: String(treasuryParsed.args['amount']),
                txHash: normalizedTx,
                blockNumber,
              });
            } catch (err: unknown) {
              throw new Error(
                `INDEXER_RETRY:TokensReleased:${this.formatError(err)}`,
              );
            }
            return 'TokensReleased';
          case 'StablecoinDeposited':
            this.logger.debug(
              `StablecoinDeposited | vault=${this.normalizeAddr(contractAddress)} buyer=${this.normalizeAddr(String(treasuryParsed.args['buyer']))} stablecoin=${this.normalizeAddr(String(treasuryParsed.args['stablecoin']))} stablecoinAmount=${String(treasuryParsed.args['stablecoinAmount'])} tokensTransferred=${String(treasuryParsed.args['tokensTransferred'])} tx=${normalizedTx}`,
            );
            return 'StablecoinDeposited';
          case 'Transfer': {
            const fromAddr = this.normalizeAddr(
              String(treasuryParsed.args['from']),
            );
            const toAddr = this.normalizeAddr(
              String(treasuryParsed.args['to']),
            );
            const amountRaw = BigInt(treasuryParsed.args['value']).toString();
            const exists = await this.transferRepo.findOne({
              where: { chainId, txHash: normalizedTx, logIndex },
            });
            if (!exists) {
              await this.transferRepo.save(
                this.transferRepo.create({
                  chainId,
                  txHash: normalizedTx,
                  logIndex,
                  tokenAddress: this.normalizeAddr(contractAddress),
                  fromAddress: fromAddr,
                  toAddress: toAddr,
                  amountRaw,
                  blockNumber: String(blockNumber),
                  isMint: fromAddr === ethers.ZeroAddress,
                  isBurn: toAddr === ethers.ZeroAddress,
                }),
              );
            }
            return 'Transfer';
          }
        }
      }

      const governanceParsed = this.parseLog(
        this.governanceInterface,
        topics,
        data,
      );
      if (governanceParsed) {
        switch (governanceParsed.name) {
          case 'ProposalCreated':
            await this.governanceHandler.handleProposalCreated({
              proposalId: String(governanceParsed.args['proposalId']),
              assetAddress: contractAddress,
              description: String(governanceParsed.args['description']),
              txHash: normalizedTx,
              blockNumber,
            });
            return 'ProposalCreated';
          case 'Voted':
            await this.governanceHandler.handleVoted({
              proposalId: String(governanceParsed.args['proposalId']),
              voterWallet: String(governanceParsed.args['voter']),
              support: Boolean(governanceParsed.args['support']),
              weight: String(governanceParsed.args['weight']),
              txHash: normalizedTx,
            });
            return 'Voted';
          case 'ProposalExecuted':
            return 'ProposalExecuted';
          case 'LiquidationActivated':
            return 'LiquidationActivated';
        }
      }

      const marketplaceParsed = this.parseLog(
        this.marketplaceInterface,
        topics,
        data,
      );
      if (marketplaceParsed) {
        switch (marketplaceParsed.name) {
          case 'ListingCreated': {
            const rawListingId = this.extractListingId(
              marketplaceParsed.args['listingId'],
            );
            const canonicalListingId = await this.resolveCanonicalListingId(
              rawListingId,
              normalizedTx,
            );
            const seller = String(marketplaceParsed.args['seller']);
            const token = String(marketplaceParsed.args['token']);
            const amount = marketplaceParsed.args['amount'] as string | bigint;
            const pricePerUnit = marketplaceParsed.args['pricePerUnit'] as
              | string
              | bigint;
            await this.upsertListingProjection({
              chainId,
              listingId: rawListingId,
              canonicalListingId,
              seller,
              tokenAddress: token,
              amountRaw: amount,
              pricePerUnitRaw: pricePerUnit,
              lastEventType: 'CREATED',
              txHash: normalizedTx,
              blockNumber,
            });
            await this.marketplaceHandler.handleListingCreated(
              canonicalListingId,
              seller,
              token,
              amount,
              normalizedTx,
            );
            return 'ListingCreated';
          }
          case 'ListingCancelled': {
            const rawListingId = this.extractListingId(
              marketplaceParsed.args['listingId'],
            );
            const canonicalListingId = await this.resolveCanonicalListingId(
              rawListingId,
              normalizedTx,
            );
            await this.upsertListingProjection({
              chainId,
              listingId: rawListingId,
              canonicalListingId,
              lastEventType: 'CANCELLED',
              txHash: normalizedTx,
              blockNumber,
            });
            await this.marketplaceHandler.handleListingCancelled(
              canonicalListingId,
              normalizedTx,
            );
            return 'ListingCancelled';
          }
          case 'TradeExecuted': {
            const rawListingId = this.extractListingId(
              marketplaceParsed.args['listingId'],
            );
            const canonicalListingId = await this.resolveCanonicalListingId(
              rawListingId,
              normalizedTx,
            );
            const seller = String(marketplaceParsed.args['seller']);
            const buyer = String(marketplaceParsed.args['buyer']);
            const paymentAmount = BigInt(
              marketplaceParsed.args['paymentAmount'] ?? 0,
            );
            const tokenAmount = BigInt(
              marketplaceParsed.args['tokenAmount'] ?? 0,
            );
            await this.upsertListingProjection({
              chainId,
              listingId: rawListingId,
              canonicalListingId,
              seller,
              lastEventType: 'TRADE_EXECUTED',
              txHash: normalizedTx,
              blockNumber,
            });
            const amountForHandler =
              paymentAmount > 0n
                ? paymentAmount.toString()
                : tokenAmount.toString();
            await this.marketplaceHandler.handleTradeExecuted(
              canonicalListingId,
              seller,
              buyer,
              amountForHandler,
              normalizedTx,
            );
            return 'TradeExecuted';
          }
        }
      }

      const yieldParsed = this.parseLog(
        this.yieldNotaryInterface,
        topics,
        data,
      );
      if (yieldParsed) {
        switch (yieldParsed.name) {
          case 'YieldRecorded':
            await this.yieldHandler.handleYieldRecorded({
              batchId: String(yieldParsed.args['batchId']),
              propertyAddress: String(yieldParsed.args['property']),
              totalNetYield: String(yieldParsed.args['amount']),
              txHash: normalizedTx,
            });
            return 'YieldRecorded';
          case 'YieldBatchMerkleRecorded':
            await this.yieldHandler.handleYieldBatchMerkleRecorded({
              batchId: String(yieldParsed.args['batchId']),
              propertyAddress: String(yieldParsed.args['property']),
              merkleRoot: String(yieldParsed.args['merkleRoot']),
              totalAmount: String(yieldParsed.args['totalAmount']),
              txHash: normalizedTx,
            });
            return 'YieldBatchMerkleRecorded';
          case 'YieldClaimed':
            await this.yieldHandler.handleYieldClaimed({
              batchId: String(yieldParsed.args['batchId']),
              account: String(yieldParsed.args['account']),
              amount: String(yieldParsed.args['amount']),
              txHash: normalizedTx,
            });
            return 'YieldClaimed';
        }
      }

      const recoveryParsed = this.parseLog(
        this.recoveryManagerInterface,
        topics,
        data,
      );
      if (recoveryParsed?.name === 'WalletRecovered') {
        const exists = await this.recoveryRepo.findOne({
          where: { chainId, txHash: normalizedTx, logIndex },
        });
        if (!exists) {
          await this.recoveryRepo.save(
            this.recoveryRepo.create({
              chainId,
              txHash: normalizedTx,
              logIndex,
              tokenAddress: this.normalizeAddr(
                String(recoveryParsed.args['tokenAddress']),
              ),
              oldWallet: this.normalizeAddr(
                String(recoveryParsed.args['oldWallet']),
              ),
              newWallet: this.normalizeAddr(
                String(recoveryParsed.args['newWallet']),
              ),
              amountRaw: BigInt(recoveryParsed.args['amount']).toString(),
              blockNumber: String(blockNumber),
            }),
          );
        }
        return 'WalletRecovered';
      }

      const oracleParsed = this.parseLog(
        this.priceOracleInterface,
        topics,
        data,
      );
      if (oracleParsed?.name === 'BandUpdated') {
        return 'BandUpdated';
      }

      for (const item of this.allInterfaces) {
        const fallbackParsed = this.parseLog(item.iface, topics, data);
        if (fallbackParsed) {
          return fallbackParsed.name;
        }
      }
    } catch (err: unknown) {
      if (err instanceof Error && err.message.startsWith('INDEXER_RETRY:')) {
        throw err;
      }
      this.logger.error(
        `Failed to route event for tx ${normalizedTx}: ${this.formatError(err)}`,
      );
    }

    return 'SMART_CONTRACT_EVENT';
  }

  private parseLog(
    contractInterface: Interface,
    topics: string[],
    data: string,
  ): LogDescription | null {
    try {
      return contractInterface.parseLog({ topics: [...topics], data });
    } catch {
      return null;
    }
  }
}
