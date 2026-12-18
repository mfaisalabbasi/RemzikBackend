import {
  Injectable,
  Logger,
  OnModuleInit,
  InternalServerErrorException,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { ethers, Wallet, NonceManager } from 'ethers';
import { PrivyClient } from '@privy-io/node';

import * as RemzikIdentityRegistryABI from './abi/RemzikIdentityRegistry.json';
import * as AssetFactoryABI from './abi/AssetFactory.json';
import * as YieldNotaryABI from './abi/YieldNotary.json';
import * as RemzikAssetTokenABI from './abi/RemzikAssetToken.json';
import * as PropertyGovernanceABI from './abi/PropertyGovernance.json';

interface AbiArtifact {
  abi?: ethers.InterfaceAbi;
  bytecode?: string;
}

@Injectable()
export class BlockchainService implements OnModuleInit {
  private readonly logger = new Logger(BlockchainService.name);

  private readonly provider: ethers.JsonRpcProvider;
  private readonly adminWallet: Wallet;
  private readonly managedSigner: NonceManager;

  private readonly registryContract: ethers.Contract;
  private readonly factoryContract: ethers.Contract;
  private readonly marketplaceContract: ethers.Contract;
  private readonly yieldNotaryContract: ethers.Contract;

  private readonly privy: PrivyClient;

  private readonly chainId: number;

  private readonly treasuryVaultInterface = new ethers.Interface([
    'function deposit(address stablecoin, uint256 amount) external',
    'event StablecoinDeposited(address indexed investor, bytes32 indexed propertyId, address indexed stablecoin, uint256 amount, uint256 timestamp)',
  ]);

  private readonly erc20Interface = new ethers.Interface([
    'event Transfer(address indexed from, address indexed to, uint256 value)',
    'function decimals() view returns (uint8)',
    'function balanceOf(address account) view returns (uint256)',
    'function allowance(address owner, address spender) view returns (uint256)',
    'function approve(address spender, uint256 amount) external returns (bool)',
  ]);

  constructor(private readonly configService: ConfigService) {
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

    const network = {
      name: networkName,
      chainId: this.chainId,
    };

    this.provider = new ethers.JsonRpcProvider(rpcUrl, network, {
      staticNetwork: true,
    });

    this.adminWallet = new ethers.Wallet(privateKey, this.provider);
    this.managedSigner = new NonceManager(this.adminWallet);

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

    this.registryContract = new ethers.Contract(
      registryAddress,
      this.extractAbi(RemzikIdentityRegistryABI as AbiArtifact),
      this.managedSigner,
    );

    this.factoryContract = new ethers.Contract(
      factoryAddress,
      this.extractAbi(AssetFactoryABI as AbiArtifact),
      this.managedSigner,
    );

    const marketplaceAbi = [
      'function createListing(string calldata listingId, address token, address paymentToken, uint256 amount, uint256 pricePerUnit) external',
      'function settleTrade(string calldata listingId, address seller, address buyer, uint256 tradePrice) external',
      'function executeOnChainTrade(string calldata listingId, uint256 purchaseAmount) external',
      'function releaseOffChainEscrowTrade(string calldata listingId, address buyer, uint256 tokenAmount) external',
      'function getListing(string calldata listingId) view returns (address seller, address token, address paymentToken, uint256 amount, uint256 pricePerUnit, bool active)',
      'function cancelListing(string calldata listingId) external',
    ];

    this.marketplaceContract = new ethers.Contract(
      marketplaceAddress,
      marketplaceAbi,
      this.managedSigner,
    );

    this.yieldNotaryContract = new ethers.Contract(
      yieldNotaryAddress,
      this.extractAbi(YieldNotaryABI as AbiArtifact),
      this.managedSigner,
    );
  }

  private extractAbi(artifact: AbiArtifact): ethers.InterfaceAbi {
    return (artifact.abi || artifact) as ethers.InterfaceAbi;
  }

  private formatError(err: unknown): string {
    return err instanceof Error ? err.message : String(err);
  }

  async onModuleInit(): Promise<void> {
    const network = await this.provider.getNetwork();

    if (Number(network.chainId) !== this.chainId) {
      throw new Error(
        `Blockchain chain mismatch. Configured=${this.chainId}, RPC=${network.chainId}`,
      );
    }

    const adminAddress = await this.adminWallet.getAddress();

    this.logger.log(
      `Blockchain Service initialized. chainId=${this.chainId}, admin=${adminAddress}`,
    );
  }

  getChainId(): number {
    return this.chainId;
  }

  getProvider(): ethers.JsonRpcProvider {
    return this.provider;
  }

  getIndexerProvider(): ethers.JsonRpcProvider {
    return this.provider;
  }

  getRegistryAddress(): string {
    return String(this.registryContract.target);
  }

  getFactoryAddress(): string {
    return String(this.factoryContract.target);
  }

  getMarketplaceAddress(): string {
    return this.configService.get<string>('MARKETPLACE_CONTRACT_ADDRESS')!;
  }

  getRegistryAbi(): ethers.InterfaceAbi {
    return this.extractAbi(RemzikIdentityRegistryABI as AbiArtifact);
  }

  getFactoryAbi(): ethers.InterfaceAbi {
    return this.extractAbi(AssetFactoryABI as AbiArtifact);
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

  async buildInvestmentCalldata(params: {
    treasuryVaultAddress: string;
    stablecoinAddress?: string;
    amount: number | string;
    decimals?: number;
  }): Promise<{
    targetContract: string;
    encodedData: string;
    valueWei: bigint;
    stablecoinAddress: string;
    stablecoinAmountWei: bigint;
    chainId: number;
  }> {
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

  async getTokenDecimals(tokenAddress: string): Promise<number> {
    const normalized = this.normalizeAddress(tokenAddress, 'tokenAddress');

    const tokenContract = new ethers.Contract(
      normalized,
      ['function decimals() view returns (uint8)'],
      this.provider,
    );

    const decimals: unknown = await tokenContract.decimals();

    return Number(decimals);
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

    const allowance: unknown = await tokenContract.allowance(owner, spender);
    return BigInt(allowance as string | number | bigint);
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

    const balance: unknown = await tokenContract.balanceOf(wallet);
    return BigInt(balance as string | number | bigint);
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
  }): Promise<{
    success: boolean;
    status: 'NOT_FOUND' | 'PENDING' | 'FAILED' | 'INVALID' | 'CONFIRMED';
    reason?: string;
    txHash: string;
    sender?: string;
    target?: string;
    stablecoinAmountWei?: bigint;
    tokenAmountWei?: bigint;
  }> {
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
        status: 'NOT_FOUND',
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
        status: 'INVALID',
        reason: 'Transaction sender does not match the investment wallet.',
        txHash,
        sender: tx.from,
        target: tx.to || undefined,
      };
    }

    if (!tx.to || tx.to.toLowerCase() !== expectedTarget.toLowerCase()) {
      return {
        success: false,
        status: 'INVALID',
        reason: 'Transaction target is not the expected TreasuryVault.',
        txHash,
        sender: tx.from,
        target: tx.to || undefined,
      };
    }

    if (tx.value !== 0n) {
      return {
        success: false,
        status: 'INVALID',
        reason:
          'Investment transaction contains unexpected native currency value.',
        txHash,
        sender: tx.from,
        target: tx.to,
      };
    }

    if (tx.data.toLowerCase() !== params.expectedCalldata.toLowerCase()) {
      return {
        success: false,
        status: 'INVALID',
        reason: 'Transaction calldata does not match the investment intent.',
        txHash,
        sender: tx.from,
        target: tx.to,
      };
    }

    const receipt = await this.provider.getTransactionReceipt(txHash);

    if (!receipt) {
      return {
        success: false,
        status: 'PENDING',
        reason: 'Transaction has been broadcast but is not mined yet.',
        txHash,
        sender: tx.from,
        target: tx.to,
      };
    }

    if (receipt.status !== 1) {
      return {
        success: false,
        status: 'FAILED',
        reason: 'Blockchain transaction reverted.',
        txHash,
        sender: tx.from,
        target: tx.to,
      };
    }

    let decodedDeposit: ethers.Result;

    try {
      decodedDeposit = this.treasuryVaultInterface.decodeFunctionData(
        'deposit',
        tx.data,
      );
    } catch {
      return {
        success: false,
        status: 'INVALID',
        reason: 'Unable to decode TreasuryVault.deposit calldata.',
        txHash,
        sender: tx.from,
        target: tx.to,
      };
    }

    const decodedStablecoin = this.normalizeAddress(
      String(decodedDeposit[0]),
      'decodedStablecoin',
    );

    const decodedAmount = BigInt(decodedDeposit[1] as string | number | bigint);

    if (decodedStablecoin.toLowerCase() !== expectedStablecoin.toLowerCase()) {
      return {
        success: false,
        status: 'INVALID',
        reason:
          'Stablecoin in transaction does not match the investment intent.',
        txHash,
        sender: tx.from,
        target: tx.to,
      };
    }

    if (decodedAmount !== params.expectedStablecoinAmountWei) {
      return {
        success: false,
        status: 'INVALID',
        reason: 'Stablecoin amount does not match the investment intent.',
        txHash,
        sender: tx.from,
        target: tx.to,
        stablecoinAmountWei: decodedAmount,
      };
    }

    let depositEventFound = false;
    let actualStablecoinAmount: bigint | undefined;

    for (const log of receipt.logs) {
      try {
        const parsed = this.treasuryVaultInterface.parseLog({
          topics: [...log.topics],
          data: log.data,
        });

        if (parsed && parsed.name === 'StablecoinDeposited') {
          const investor = this.normalizeAddress(
            String(parsed.args[0]),
            'deposit investor',
          );
          const stablecoin = this.normalizeAddress(
            String(parsed.args[2]),
            'deposit stablecoin',
          );
          const amount = BigInt(parsed.args[3] as string | number | bigint);

          if (
            investor.toLowerCase() === expectedSender.toLowerCase() &&
            stablecoin.toLowerCase() === expectedStablecoin.toLowerCase() &&
            amount === params.expectedStablecoinAmountWei
          ) {
            depositEventFound = true;
            actualStablecoinAmount = amount;
          }
        }
      } catch {
        // Not a TreasuryVault event.
      }
    }

    if (!depositEventFound) {
      return {
        success: false,
        status: 'INVALID',
        reason:
          'TreasuryVault StablecoinDeposited event was not found with the expected investor, stablecoin and amount.',
        txHash,
        sender: tx.from,
        target: tx.to,
      };
    }

    let stablecoinTransferFound = false;

    for (const log of receipt.logs) {
      try {
        const parsed = this.erc20Interface.parseLog({
          topics: [...log.topics],
          data: log.data,
        });

        if (parsed && parsed.name === 'Transfer') {
          const from = this.normalizeAddress(
            String(parsed.args[0]),
            'stablecoin transfer from',
          );
          const to = this.normalizeAddress(
            String(parsed.args[1]),
            'stablecoin transfer to',
          );
          const amount = BigInt(parsed.args[2] as string | number | bigint);

          if (
            from.toLowerCase() === expectedSender.toLowerCase() &&
            to.toLowerCase() === expectedTarget.toLowerCase() &&
            amount === params.expectedStablecoinAmountWei
          ) {
            stablecoinTransferFound = true;
            break;
          }
        }
      } catch {
        // Not an ERC20 Transfer event.
      }
    }

    if (!stablecoinTransferFound) {
      return {
        success: false,
        status: 'INVALID',
        reason:
          'Expected stablecoin transfer from investor to TreasuryVault was not found.',
        txHash,
        sender: tx.from,
        target: tx.to,
        stablecoinAmountWei: actualStablecoinAmount,
      };
    }

    let tokenTransferFound = false;
    let actualTokenAmount: bigint | undefined;

    if (params.expectedTokenAddress) {
      for (const log of receipt.logs) {
        try {
          const parsed = this.erc20Interface.parseLog({
            topics: [...log.topics],
            data: log.data,
          });

          if (parsed && parsed.name === 'Transfer') {
            const from = this.normalizeAddress(
              String(parsed.args[0]),
              'asset token transfer from',
            );
            const to = this.normalizeAddress(
              String(parsed.args[1]),
              'asset token transfer to',
            );
            const amount = BigInt(parsed.args[2] as string | number | bigint);

            if (
              from.toLowerCase() === expectedTarget.toLowerCase() &&
              to.toLowerCase() === expectedSender.toLowerCase()
            ) {
              if (
                params.expectedTokenAmountWei !== undefined &&
                amount !== params.expectedTokenAmountWei
              ) {
                continue;
              }

              tokenTransferFound = true;
              actualTokenAmount = amount;
              break;
            }
          }
        } catch {
          // Ignore unrelated logs.
        }
      }

      if (!tokenTransferFound) {
        return {
          success: false,
          status: 'INVALID',
          reason:
            'Expected asset-token transfer from TreasuryVault to investor was not found.',
          txHash,
          sender: tx.from,
          target: tx.to,
          stablecoinAmountWei: actualStablecoinAmount,
        };
      }
    }

    return {
      success: true,
      status: 'CONFIRMED',
      txHash,
      sender: tx.from,
      target: tx.to,
      stablecoinAmountWei: actualStablecoinAmount,
      tokenAmountWei: actualTokenAmount,
    };
  }

  async verifyOnChainIntent(params: {
    txHash: string;
    expectedSender: string;
    expectedTarget: string;
    expectedCalldata: string;
    expectedValue?: string | bigint;
  }): Promise<{
    success: boolean;
    reason?: string;
  }> {
    try {
      const txHash = this.normalizeTxHash(params.txHash);
      const tx = await this.provider.getTransaction(txHash);

      if (!tx) {
        return { success: false, reason: 'Transaction not found on-chain.' };
      }

      const receipt = await this.provider.getTransactionReceipt(txHash);

      if (!receipt) {
        return {
          success: false,
          reason: 'Transaction has not been mined yet.',
        };
      }

      if (receipt.status !== 1) {
        return { success: false, reason: 'Transaction reverted on-chain.' };
      }

      if (tx.from.toLowerCase() !== params.expectedSender.toLowerCase()) {
        return { success: false, reason: 'Transaction sender mismatch.' };
      }

      if (
        !tx.to ||
        tx.to.toLowerCase() !== params.expectedTarget.toLowerCase()
      ) {
        return { success: false, reason: 'Transaction target mismatch.' };
      }

      if (tx.data.toLowerCase() !== params.expectedCalldata.toLowerCase()) {
        return { success: false, reason: 'Transaction calldata mismatch.' };
      }

      if (
        params.expectedValue !== undefined &&
        tx.value !== BigInt(params.expectedValue)
      ) {
        return { success: false, reason: 'Transaction native value mismatch.' };
      }

      return { success: true };
    } catch (error: unknown) {
      const message = this.formatError(error);
      this.logger.error(`Error verifying on-chain intent: ${message}`);
      return { success: false, reason: message };
    }
  }

  async generateEmbeddedWalletForUser(privyUserId: string): Promise<string> {
    try {
      this.logger.log(
        `Provisioning Privy recovery wallet for Privy user ${privyUserId}`,
      );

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

      if (!wallet || !wallet.address) {
        throw new Error('Privy did not return a valid wallet address.');
      }

      this.logger.log(`Privy recovery wallet created: ${wallet.address}`);
      return wallet.address;
    } catch (error: unknown) {
      this.logger.error(
        `Privy wallet provisioning failed: ${this.formatError(error)}`,
      );
      throw error;
    }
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
  ): Promise<void> {
    const ownerAddress = await this.adminWallet.getAddress();
    const token = this.normalizeAddress(tokenAddress, 'tokenAddress');
    const spender = this.normalizeAddress(spenderAddress, 'spenderAddress');

    const tokenContract = new ethers.Contract(
      token,
      [
        'function allowance(address owner, address spender) view returns (uint256)',
        'function approve(address spender, uint256 amount) external returns (bool)',
      ],
      this.managedSigner,
    );

    const currentAllowance: unknown = await tokenContract.allowance(
      ownerAddress,
      spender,
    );

    if (BigInt(currentAllowance as string | number | bigint) >= amountWei) {
      return;
    }

    this.logger.warn(
      `Admin stablecoin allowance too low. Approving ${spender}.`,
    );

    const tx = (await tokenContract.approve(
      spender,
      ethers.MaxUint256,
    )) as ethers.ContractTransactionResponse;
    const receipt = await tx.wait();

    if (!receipt || receipt.status !== 1) {
      throw new Error('Admin stablecoin approval transaction failed.');
    }

    this.logger.log(`Admin stablecoin approval confirmed: ${tx.hash}`);
  }

  async executeServerSideTransaction(params: {
    targetContract: string;
    encodedData: string;
    valueWei?: string | bigint;
  }): Promise<ethers.TransactionReceipt> {
    try {
      const target = this.normalizeAddress(
        params.targetContract,
        'targetContract',
      );

      let cleanData = params.encodedData
        ? String(params.encodedData).trim()
        : '0x';

      if (!cleanData.startsWith('0x')) {
        cleanData = `0x${cleanData}`;
      }

      const value =
        params.valueWei !== undefined ? BigInt(params.valueWei) : 0n;

      const tx = await this.managedSigner.sendTransaction({
        to: target,
        data: cleanData,
        value,
      });

      this.logger.log(`Admin transaction broadcast: ${tx.hash}`);

      const receipt = await tx.wait();

      if (!receipt || receipt.status !== 1) {
        throw new Error(`Admin blockchain transaction failed: ${tx.hash}`);
      }

      return receipt;
    } catch (error: unknown) {
      const message = this.formatError(error);
      this.logger.error(`Admin blockchain execution failed: ${message}`);
      throw new InternalServerErrorException(
        `Blockchain execution failed: ${message}`,
      );
    }
  }

  async executeWalletRecovery(
    tokenAddress: string,
    oldWallet: string,
    newWallet: string,
    amount: string,
  ): Promise<string> {
    const rawManagerAddress = this.configService.get<string>(
      'RECOVERY_MANAGER_CONTRACT_ADDRESS',
    );

    if (!rawManagerAddress) {
      throw new Error('RECOVERY_MANAGER_CONTRACT_ADDRESS is missing.');
    }

    const recoveryManagerAddress = this.normalizeAddress(
      rawManagerAddress,
      'recoveryManagerAddress',
    );
    const normalizedToken = this.normalizeAddress(tokenAddress, 'tokenAddress');
    const normalizedOldWallet = this.normalizeAddress(oldWallet, 'oldWallet');
    const normalizedNewWallet = this.normalizeAddress(newWallet, 'newWallet');

    if (normalizedOldWallet === normalizedNewWallet) {
      throw new Error('Old wallet and new wallet must be different.');
    }

    const parsedAmount = BigInt(String(amount || '0').trim());
    if (parsedAmount <= 0n) {
      throw new Error('Recovery amount must be greater than zero.');
    }

    const recoveryContract = new ethers.Contract(
      recoveryManagerAddress,
      [
        'function recoverWallet(address tokenAddress, address oldWallet, address newWallet, uint256 amount) external',
      ],
      this.managedSigner,
    );

    const tx = (await recoveryContract.recoverWallet(
      normalizedToken,
      normalizedOldWallet,
      normalizedNewWallet,
      parsedAmount,
    )) as ethers.ContractTransactionResponse;

    const receipt = await tx.wait();

    if (!receipt || receipt.status !== 1) {
      throw new Error('Wallet recovery transaction failed.');
    }

    this.logger.log(`Wallet recovery confirmed: ${tx.hash}`);
    return tx.hash;
  }

  async settleTrade(
    listingId: string,
    _sellerAddress: string,
    buyerAddress: string,
    purchaseAmount: string | bigint,
  ) {
    const tx = (await this.marketplaceContract.releaseOffChainEscrowTrade(
      listingId,
      buyerAddress,
      BigInt(purchaseAmount),
    )) as ethers.ContractTransactionResponse;

    const receipt = await tx.wait();

    if (!receipt || receipt.status !== 1) {
      throw new Error(`Off-chain trade settlement failed for ${listingId}`);
    }

    this.logger.log(`Off-chain escrow asset release confirmed: ${tx.hash}`);

    return receipt;
  }

  async createListingOnChain(
    listingId: string,
    tokenAddress: string,
    paymentToken: string,
    amount: string | bigint,
    pricePerUnit: string | bigint,
  ) {
    const tx = (await this.marketplaceContract.createListing(
      listingId,
      tokenAddress,
      paymentToken,
      BigInt(amount),
      BigInt(pricePerUnit),
    )) as ethers.ContractTransactionResponse;

    const receipt = await tx.wait();

    if (!receipt || receipt.status !== 1) {
      throw new Error(`Listing creation failed: ${listingId}`);
    }

    return tx;
  }

  async executeOnChainTrade(
    listingId: string,
    purchaseAmount: string | bigint,
  ) {
    const tx = (await this.marketplaceContract.executeOnChainTrade(
      listingId,
      BigInt(purchaseAmount),
    )) as ethers.ContractTransactionResponse;

    const receipt = await tx.wait();

    if (!receipt || receipt.status !== 1) {
      throw new Error(`On-chain trade failed: ${listingId}`);
    }

    this.logger.log(`On-chain trade confirmed: ${tx.hash}`);

    return receipt;
  }

  async isListingActive(listingId: string): Promise<boolean> {
    try {
      const listing = (await this.marketplaceContract.getListing(
        listingId,
      )) as {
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
    const tokenContract = new ethers.Contract(
      tokenAddress,
      ['function allowance(address, address) view returns (uint256)'],
      this.provider,
    );

    const allowance: unknown = await tokenContract.allowance(
      sellerWallet,
      spenderAddress,
    );

    return (
      BigInt(allowance as string | number | bigint) >=
      ethers.parseUnits(requiredAmount, decimals)
    );
  }

  async getAllowance(
    tokenAddress: string,
    owner: string,
    spender: string,
  ): Promise<bigint> {
    const tokenContract = new ethers.Contract(
      tokenAddress,
      ['function allowance(address, address) view returns (uint256)'],
      this.provider,
    );

    const allowance: unknown = await tokenContract.allowance(owner, spender);
    return BigInt(allowance as string | number | bigint);
  }

  async getAssetTokenBalance(
    tokenAddress: string,
    walletAddress: string,
  ): Promise<string> {
    const balance = await this.getTokenBalance(tokenAddress, walletAddress);
    return balance.toString();
  }

  async ensureFactoryLinked() {
    const tokenDeployer = String(await this.factoryContract.tokenDeployer());
    const govDeployer = String(await this.factoryContract.govDeployer());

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
      this.logger.warn('Linking deployers to AssetFactory...');

      const tx = (await this.factoryContract.setDeployers(
        envTokenDeployer,
        envGovDeployer,
      )) as ethers.ContractTransactionResponse;

      const receipt = await tx.wait();

      if (!receipt || receipt.status !== 1) {
        throw new Error('Failed to link AssetFactory deployers.');
      }

      return tx;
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
  ): Promise<{
    tokenAddress: string;
    treasuryAddress: string;
    governanceAddress: string;
  }> {
    await this.ensureFactoryLinked();

    const adminWalletAddress = await this.adminWallet.getAddress();
    const factoryAddress = await this.factoryContract.getAddress();

    const tokenBytecode = (RemzikAssetTokenABI as AbiArtifact).bytecode;
    const govBytecode = (PropertyGovernanceABI as AbiArtifact).bytecode;

    if (!tokenBytecode)
      throw new Error('RemzikAssetToken bytecode is missing.');
    if (!govBytecode)
      throw new Error('PropertyGovernance bytecode is missing.');

    const formattedPropertyId =
      typeof propertyId === 'string' &&
      propertyId.startsWith('0x') &&
      propertyId.length === 66
        ? propertyId
        : ethers.id(propertyId);

    const govArgs = ethers.AbiCoder.defaultAbiCoder().encode(
      ['address', 'address', 'address', 'address'],
      [
        factoryAddress,
        adminWalletAddress,
        ethers.ZeroAddress,
        adminWalletAddress,
      ],
    );

    const tokenArgs = ethers.AbiCoder.defaultAbiCoder().encode(
      ['string', 'string', 'string', 'address', 'address', 'address'],
      [
        name,
        symbol,
        metadataHash,
        registryAddress,
        adminWalletAddress,
        factoryAddress,
      ],
    );

    const tx = (await this.factoryContract.deployAssetWithBytecode(
      tokenBytecode,
      tokenArgs,
      govBytecode,
      govArgs,
      name,
      BigInt(supply),
      formattedPropertyId,
      adminWalletAddress,
      { gasLimit: 5_000_000n },
    )) as ethers.ContractTransactionResponse;

    const receipt = await tx.wait();

    if (!receipt || receipt.status === 0) {
      throw new Error('Asset deployment failed.');
    }

    let deployedTokenAddress = '';
    let deployedTreasuryAddress = '';
    let deployedGovAddress = '';

    for (const log of receipt.logs) {
      try {
        const parsedLog = this.factoryContract.interface.parseLog({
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

    const govContract = new ethers.Contract(
      deployedGovAddress,
      [
        'function setToken(address _token) external',
        'function token() view returns (address)',
      ],
      this.managedSigner,
    );

    const existingToken = String(await govContract.token());

    if (existingToken === ethers.ZeroAddress) {
      const linkTx = (await govContract.setToken(
        deployedTokenAddress,
      )) as ethers.ContractTransactionResponse;
      const linkReceipt = await linkTx.wait();

      if (!linkReceipt || linkReceipt.status !== 1) {
        throw new Error('Failed to link token to governance.');
      }
    }

    return {
      tokenAddress: deployedTokenAddress,
      treasuryAddress: deployedTreasuryAddress,
      governanceAddress: deployedGovAddress,
    };
  }

  async updatePriceBandOnChain(tokenAddress: string, min: string, max: string) {
    const oracleAddress = this.configService.get<string>(
      'PRICE_ORACLE_CONTRACT_ADDRESS',
    );

    if (!oracleAddress) {
      throw new Error('PRICE_ORACLE_CONTRACT_ADDRESS is missing.');
    }

    const oracleContract = new ethers.Contract(
      oracleAddress,
      [
        'function setPriceBand(address token, uint256 lowerBound, uint256 upperBound) external',
      ],
      this.managedSigner,
    );

    const tx = (await oracleContract.setPriceBand(
      tokenAddress,
      BigInt(min),
      BigInt(max),
    )) as ethers.ContractTransactionResponse;

    const receipt = await tx.wait();

    if (!receipt || receipt.status !== 1) {
      throw new Error('Price band update failed.');
    }

    return tx;
  }

  async registerIdentity(investorWallet: string, status: boolean) {
    const wallet = this.normalizeAddress(investorWallet, 'investorWallet');
    const tx = (await this.registryContract.registerIdentity(
      wallet,
      status,
    )) as ethers.ContractTransactionResponse;
    const receipt = await tx.wait();

    if (!receipt || receipt.status !== 1) {
      throw new Error(`Identity registration failed for ${wallet}`);
    }

    return tx;
  }

  async toggleFreeze(investorWallet: string, shouldFreeze: boolean) {
    const wallet = this.normalizeAddress(investorWallet, 'investorWallet');
    const tx = (await this.registryContract.toggleFreeze(
      wallet,
      shouldFreeze,
    )) as ethers.ContractTransactionResponse;
    const receipt = await tx.wait();

    if (!receipt || receipt.status !== 1) {
      throw new Error(`Identity freeze update failed for ${wallet}`);
    }

    return tx;
  }

  async isVerified(investorWallet: string): Promise<boolean> {
    const wallet = this.normalizeAddress(investorWallet, 'investorWallet');
    return Boolean(await this.registryContract.isClearToTrade(wallet));
  }

  async ensureWalletWhitelisted(walletAddress: string) {
    const wallet = this.normalizeAddress(walletAddress, 'walletAddress');
    const isClear = await this.registryContract.isClearToTrade(wallet);

    if (!isClear) {
      this.logger.warn(`Wallet ${wallet} is not whitelisted.`);
      const tx = await this.registerIdentity(wallet, true);
      this.logger.log(`Wallet ${wallet} registered on-chain: ${tx.hash}`);
      return tx;
    }

    return undefined;
  }

  async transferFromTreasuryVault(
    tokenAddress: string,
    treasuryAddress: string,
    to: string,
    amountUnits: string,
    decimals = 18,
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
    const vaultBalance: unknown = await tokenContract.balanceOf(treasury);

    if (BigInt(vaultBalance as string | number | bigint) < parsedAmount) {
      throw new Error(
        `TreasuryVault balance insufficient. Required=${parsedAmount}, available=${vaultBalance}`,
      );
    }

    const treasuryVaultContract = new ethers.Contract(
      treasury,
      [
        'function releaseTokens(address token, address to, uint256 amount) external',
      ],
      this.managedSigner,
    );

    const tx = (await treasuryVaultContract.releaseTokens(
      token,
      recipient,
      parsedAmount,
    )) as ethers.ContractTransactionResponse;

    const receipt = await tx.wait();

    if (!receipt || receipt.status !== 1) {
      throw new Error('TreasuryVault token release failed.');
    }

    return receipt;
  }

  async recordYieldOnChain(
    batchId: string,
    propertyAddress: string,
    totalNetYieldWei: string,
  ) {
    const hashedBatchId = this.formatBatchIdToBytes32(batchId);

    const tx = (await this.yieldNotaryContract.recordYield(
      hashedBatchId,
      propertyAddress,
      BigInt(totalNetYieldWei),
    )) as ethers.ContractTransactionResponse;

    const receipt = await tx.wait();

    if (!receipt || receipt.status !== 1) {
      throw new Error(`Yield recording failed for batch ${batchId}`);
    }

    return tx;
  }

  async recordYieldWithMerkleOnChain(
    batchId: string,
    propertyAddress: string,
    merkleRoot: string,
    totalOnChainAmountWei: string,
  ) {
    this.logger.log(`Anchoring Merkle root ${merkleRoot} for batch ${batchId}`);

    const hashedBatchId = this.formatBatchIdToBytes32(batchId);

    const tx = (await this.yieldNotaryContract.recordYieldWithMerkle(
      hashedBatchId,
      propertyAddress,
      merkleRoot,
      BigInt(totalOnChainAmountWei),
      { gasLimit: 300_000n },
    )) as ethers.ContractTransactionResponse;

    const receipt = await tx.wait();

    if (!receipt || receipt.status === 0) {
      throw new InternalServerErrorException(
        `YieldNotary.recordYieldWithMerkle reverted for batch ${batchId}`,
      );
    }

    this.logger.log(`Merkle root anchored: ${tx.hash}`);
    return receipt;
  }

  async createProposalOnChain(
    governanceAddress: string,
    description: string,
    duration: number,
  ) {
    const governance = this.normalizeAddress(
      governanceAddress,
      'governanceAddress',
    );
    const cleanDescription = String(description || '').trim();
    const numericDuration = Number(duration);

    if (!cleanDescription) {
      throw new Error('Proposal description is required.');
    }
    if (!Number.isFinite(numericDuration) || numericDuration <= 0) {
      throw new Error('Proposal duration must be greater than zero.');
    }

    const governanceContract = new ethers.Contract(
      governance,
      [
        'function createProposal(string memory _description, uint256 _duration) external',
      ],
      this.managedSigner,
    );

    const tx = (await governanceContract.createProposal(
      cleanDescription,
      Math.floor(numericDuration),
    )) as ethers.ContractTransactionResponse;
    const receipt = await tx.wait();

    if (!receipt || receipt.status !== 1) {
      throw new Error('Proposal creation failed.');
    }

    return tx;
  }

  async executeProposalOnChain(governanceAddress: string, proposalId: number) {
    const governance = this.normalizeAddress(
      governanceAddress,
      'governanceAddress',
    );
    const numericProposalId = Number(proposalId);

    if (!Number.isInteger(numericProposalId) || numericProposalId <= 0) {
      throw new Error(`Invalid proposal ID: ${proposalId}`);
    }

    const governanceContract = new ethers.Contract(
      governance,
      ['function executeProposal(uint256 _proposalId) external'],
      this.managedSigner,
    );

    const tx = (await governanceContract.executeProposal(
      numericProposalId,
    )) as ethers.ContractTransactionResponse;
    const receipt = await tx.wait();

    if (!receipt || receipt.status !== 1) {
      throw new Error(`Proposal execution failed: ${numericProposalId}`);
    }

    return tx;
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

    const governanceContract = new ethers.Contract(
      governance,
      [
        'function proposals(uint256) view returns (string description, uint256 voteYes, uint256 voteNo, uint256 deadline, bool executed, bool exists)',
      ],
      this.provider,
    );

    return governanceContract.proposals(numericProposalId) as Promise<unknown>;
  }

  async triggerLiquidationOnChain(governanceAddress: string) {
    const governance = this.normalizeAddress(
      governanceAddress,
      'governanceAddress',
    );

    const governanceContract = new ethers.Contract(
      governance,
      ['function emergencyLiquidate() external'],
      this.managedSigner,
    );

    try {
      const tx =
        (await governanceContract.emergencyLiquidate()) as ethers.ContractTransactionResponse;
      const receipt = await tx.wait();

      if (!receipt || receipt.status !== 1) {
        throw new Error('Emergency liquidation transaction failed.');
      }

      return tx;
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
        return {
          alreadyLiquidated: true,
          governanceAddress: governance,
        };
      }

      throw error;
    }
  }

  async updatePriceBand(tokenAddress: string, min: string, max: string) {
    return this.updatePriceBandOnChain(tokenAddress, min, max);
  }

  async getTransactionReceipt(
    txHash: string,
  ): Promise<ethers.TransactionReceipt | null> {
    const cleanHash = this.normalizeTxHash(txHash);
    return await this.provider.getTransactionReceipt(cleanHash);
  }

  async getPriceBand(
    tokenAddress: string,
  ): Promise<{ min: bigint; max: bigint }> {
    const oracleAddress = this.configService.get<string>(
      'PRICE_ORACLE_CONTRACT_ADDRESS',
    );

    if (!oracleAddress) {
      throw new Error('PRICE_ORACLE_CONTRACT_ADDRESS is missing.');
    }

    const oracleContract = new ethers.Contract(
      oracleAddress,
      [
        'function getPriceBand(address token) external view returns (uint256, uint256)',
      ],
      this.provider,
    );

    const [min, max] = (await oracleContract.getPriceBand(tokenAddress)) as [
      unknown,
      unknown,
    ];
    return {
      min: BigInt(min as string | number | bigint),
      max: BigInt(max as string | number | bigint),
    };
  }
}
