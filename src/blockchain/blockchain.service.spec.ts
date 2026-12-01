import { InternalServerErrorException } from '@nestjs/common';
import { ethers } from 'ethers';

jest.mock('@privy-io/node', () => ({
  PrivyClient: jest.fn().mockImplementation(() => ({
    wallets: () => ({
      create: jest.fn(),
    }),
  })),
}));

jest.mock('./abi/RemzikIdentityRegistry.json', () => ({ abi: [] }), {
  virtual: true,
});
jest.mock(
  './abi/AssetFactory.json',
  () => ({
    abi: [
      'event AssetPodDeployed(address indexed tokenAddress, address indexed treasuryAddress, address indexed governanceAddress)',
    ],
    bytecode: '0x60806040',
  }),
  {
    virtual: true,
  },
);
jest.mock('./abi/YieldNotary.json', () => ({ abi: [] }), { virtual: true });
jest.mock(
  './abi/RemzikAssetToken.json',
  () => ({ abi: [], bytecode: '0x60806041' }),
  { virtual: true },
);
jest.mock(
  './abi/PropertyGovernance.json',
  () => ({ abi: [], bytecode: '0x60806042' }),
  { virtual: true },
);

import { BlockchainService } from './blockchain.service';

describe('BlockchainService', () => {
  let service: BlockchainService;
  let configValues: Record<string, string>;
  let mockProvider: any;
  let mockAdminWallet: any;
  let mockManagedSigner: any;

  const vaultAddr = '0x1111111111111111111111111111111111111111';
  const usdcAddr = '0x2222222222222222222222222222222222222222';
  const investorAddr = '0x3333333333333333333333333333333333333333';
  const rwaTokenAddr = '0x4444444444444444444444444444444444444444';
  const govAddr = '0x5555555555555555555555555555555555555555';
  const oracleAddr = '0x6666666666666666666666666666666666666666';
  const recoveryAddr = '0x7777777777777777777777777777777777777777';
  const validTxHash =
    '0xaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa';
  const testPrivateKey =
    '0x0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef';

  const makeMockContract = (methods: Record<string, jest.Mock> = {}) => ({
    ...methods,
  });

  beforeEach(() => {
    configValues = {
      BLOCKCHAIN_RPC_URL: 'http://127.0.0.1:8545',
      ADMIN_PRIVATE_KEY: testPrivateKey,
      CHAIN_ID: '31337',
      COMPLIANCE_CONTRACT_ADDRESS: '0x8888888888888888888888888888888888888888',
      ASSET_FACTORY_CONTRACT_ADDRESS:
        '0x9999999999999999999999999999999999999999',
      MARKETPLACE_CONTRACT_ADDRESS:
        '0x1212121212121212121212121212121212121212',
      YIELD_NOTARY_ADDRESS: '0x1313131313131313131313131313131313131313',
      PRICE_ORACLE_CONTRACT_ADDRESS: oracleAddr,
      RECOVERY_MANAGER_CONTRACT_ADDRESS: recoveryAddr,
      TOKEN_DEPLOYER_ADDRESS: '0x1414141414141414141414141414141414141414',
      GOV_DEPLOYER_ADDRESS: '0x1515151515151515151515151515151515151515',
      DEFAULT_STABLECOIN_ADDRESS: usdcAddr,
      PRIVY_APP_ID: 'app-id',
      PRIVY_APP_SECRET: 'app-secret',
    };

    const mockConfig: any = {
      get: jest.fn((key: string) => configValues[key]),
    };

    service = new BlockchainService(mockConfig);

    mockProvider = {
      getNetwork: jest.fn().mockResolvedValue({ chainId: 31337n }),
      getTransaction: jest.fn(),
      getTransactionReceipt: jest.fn(),
    };

    mockAdminWallet = {
      getAddress: jest
        .fn()
        .mockResolvedValue('0x1616161616161616161616161616161616161616'),
    };

    mockManagedSigner = {
      sendTransaction: jest.fn().mockResolvedValue({
        hash: validTxHash,
        wait: jest.fn().mockResolvedValue({ status: 1, logs: [] }),
      }),
    };

    (service as any).provider = mockProvider;
    (service as any).adminWallet = mockAdminWallet;
    (service as any).managedSigner = mockManagedSigner;
  });

  afterEach(() => {
    jest.restoreAllMocks();
  });

  describe('onModuleInit', () => {
    it('succeeds when RPC chainId matches configured CHAIN_ID', async () => {
      await expect(service.onModuleInit()).resolves.toBeUndefined();
      expect(service.getChainId()).toBe(31337);
    });

    it('throws when RPC chainId mismatches configured CHAIN_ID', async () => {
      mockProvider.getNetwork.mockResolvedValueOnce({ chainId: 1n });
      await expect(service.onModuleInit()).rejects.toThrow(
        /Blockchain chain mismatch/,
      );
    });
  });

  describe('buildInvestmentCalldata', () => {
    it('encodes deposit calldata with 6 decimals by default and returns expected amounts', async () => {
      const built = await service.buildInvestmentCalldata({
        treasuryVaultAddress: vaultAddr,
        amount: '250.5',
      });

      const expectedWei = ethers.parseUnits('250.5', 6);
      const vaultIface = new ethers.Interface([
        'function deposit(address stablecoin, uint256 amount) external',
      ]);

      expect(built).toEqual({
        targetContract: vaultAddr,
        encodedData: vaultIface.encodeFunctionData('deposit', [
          usdcAddr,
          expectedWei,
        ]),
        valueWei: 0n,
        stablecoinAddress: usdcAddr,
        stablecoinAmountWei: expectedWei,
        chainId: 31337,
      });
    });

    it('rejects non-positive amounts', async () => {
      await expect(
        service.buildInvestmentCalldata({
          treasuryVaultAddress: vaultAddr,
          amount: 0,
        }),
      ).rejects.toThrow(/Invalid investment amount/);
    });
  });

  describe('verifyOnChainIntent', () => {
    const calldata = '0x1234';

    it('returns NOT_FOUND message when tx is missing', async () => {
      mockProvider.getTransaction.mockResolvedValueOnce(null);

      const res = await service.verifyOnChainIntent({
        txHash: validTxHash,
        expectedSender: investorAddr,
        expectedTarget: vaultAddr,
        expectedCalldata: calldata,
      });

      expect(res).toEqual({
        success: false,
        reason: 'Transaction not found on-chain.',
      });
    });

    it('returns success: true when tx and receipt match all expectations', async () => {
      mockProvider.getTransaction.mockResolvedValueOnce({
        from: investorAddr,
        to: vaultAddr,
        data: calldata,
        value: 0n,
      });
      mockProvider.getTransactionReceipt.mockResolvedValueOnce({ status: 1 });

      const res = await service.verifyOnChainIntent({
        txHash: validTxHash,
        expectedSender: investorAddr,
        expectedTarget: vaultAddr,
        expectedCalldata: calldata,
        expectedValue: '0',
      });

      expect(res).toEqual({ success: true });
    });
  });

  describe('verifyInvestmentTransaction', () => {
    it('returns NOT_FOUND when transaction is absent on RPC', async () => {
      mockProvider.getTransaction.mockResolvedValueOnce(null);

      const res = await service.verifyInvestmentTransaction({
        txHash: validTxHash,
        expectedSender: investorAddr,
        expectedTarget: vaultAddr,
        expectedStablecoin: usdcAddr,
        expectedStablecoinAmountWei: 1_000_000n,
        expectedCalldata: '0x00',
      });

      expect(res.status).toBe('NOT_FOUND');
      expect(res.success).toBe(false);
    });

    it('returns PENDING when receipt has not been mined yet', async () => {
      const amountWei = 1_000_000n;
      const iface = new ethers.Interface([
        'function deposit(address stablecoin, uint256 amount) external',
      ]);
      const data = iface.encodeFunctionData('deposit', [usdcAddr, amountWei]);

      mockProvider.getTransaction.mockResolvedValueOnce({
        from: investorAddr,
        to: vaultAddr,
        value: 0n,
        data,
      });
      mockProvider.getTransactionReceipt.mockResolvedValueOnce(null);

      const res = await service.verifyInvestmentTransaction({
        txHash: validTxHash,
        expectedSender: investorAddr,
        expectedTarget: vaultAddr,
        expectedStablecoin: usdcAddr,
        expectedStablecoinAmountWei: amountWei,
        expectedCalldata: data,
      });

      expect(res.status).toBe('PENDING');
      expect(res.success).toBe(false);
    });

    it('confirms when deposit calldata, StablecoinDeposited event, stablecoin transfer, and RWA token transfer match', async () => {
      const amountWei = 50_000_000n;
      const rwaWei = 50_000_000_000_000_000_000n;

      const vaultIface = new ethers.Interface([
        'function deposit(address stablecoin, uint256 amount) external',
        'event StablecoinDeposited(address indexed investor, bytes32 indexed propertyId, address indexed stablecoin, uint256 amount, uint256 timestamp)',
      ]);
      const erc20Iface = new ethers.Interface([
        'event Transfer(address indexed from, address indexed to, uint256 value)',
      ]);

      const calldata = vaultIface.encodeFunctionData('deposit', [
        usdcAddr,
        amountWei,
      ]);

      const depositLog = vaultIface.encodeEventLog(
        vaultIface.getEvent('StablecoinDeposited')!,
        [investorAddr, ethers.id('prop-1'), usdcAddr, amountWei, 1733020000n],
      );

      const usdcTransferLog = erc20Iface.encodeEventLog(
        erc20Iface.getEvent('Transfer')!,
        [investorAddr, vaultAddr, amountWei],
      );

      const rwaTransferLog = erc20Iface.encodeEventLog(
        erc20Iface.getEvent('Transfer')!,
        [vaultAddr, investorAddr, rwaWei],
      );

      mockProvider.getTransaction.mockResolvedValueOnce({
        from: investorAddr,
        to: vaultAddr,
        value: 0n,
        data: calldata,
      });

      mockProvider.getTransactionReceipt.mockResolvedValueOnce({
        status: 1,
        logs: [
          {
            address: usdcAddr,
            topics: depositLog.topics,
            data: depositLog.data,
          },
          {
            address: usdcAddr,
            topics: usdcTransferLog.topics,
            data: usdcTransferLog.data,
          },
          {
            address: rwaTokenAddr,
            topics: rwaTransferLog.topics,
            data: rwaTransferLog.data,
          },
        ],
      });

      const res = await service.verifyInvestmentTransaction({
        txHash: validTxHash,
        expectedSender: investorAddr,
        expectedTarget: vaultAddr,
        expectedStablecoin: usdcAddr,
        expectedStablecoinAmountWei: amountWei,
        expectedCalldata: calldata,
        expectedTokenAddress: rwaTokenAddr,
        expectedTokenAmountWei: rwaWei,
      });

      expect(res).toEqual({
        success: true,
        status: 'CONFIRMED',
        txHash: validTxHash,
        sender: investorAddr,
        target: vaultAddr,
        stablecoinAmountWei: amountWei,
        tokenAmountWei: rwaWei,
      });
    });
  });

  describe('wallets, allowances, and server-side execution', () => {
    it('throws from getWalletIdForUser to prevent returning admin signer for investor txs', async () => {
      await expect(service.getWalletIdForUser('privy-u1')).rejects.toThrow(
        /getWalletIdForUser\(\) cannot return the backend admin signer/,
      );
    });

    it('skips approval tx when allowance already covers required amount', async () => {
      const approveMock = jest.fn();
      jest.spyOn(ethers, 'Contract').mockImplementationOnce(
        () =>
          makeMockContract({
            allowance: jest.fn().mockResolvedValue(5_000n),
            approve: approveMock,
          }) as any,
      );

      await expect(
        service.ensureTokenAllowance(usdcAddr, vaultAddr, 1_000n),
      ).resolves.toBeUndefined();
      expect(approveMock).not.toHaveBeenCalled();
    });

    it('wraps server-side execution failures in InternalServerErrorException', async () => {
      mockManagedSigner.sendTransaction.mockRejectedValueOnce(
        new Error('nonce too low'),
      );

      await expect(
        service.executeServerSideTransaction({
          targetContract: vaultAddr,
          encodedData: '0xabcd',
        }),
      ).rejects.toThrow(InternalServerErrorException);
    });

    it('executes wallet recovery and returns tx hash', async () => {
      const txMock = {
        hash: validTxHash,
        wait: jest.fn().mockResolvedValue({ status: 1 }),
      };
      jest.spyOn(ethers, 'Contract').mockImplementationOnce(
        () =>
          makeMockContract({
            recoverWallet: jest.fn().mockResolvedValue(txMock),
          }) as any,
      );

      const hash = await service.executeWalletRecovery(
        rwaTokenAddr,
        investorAddr,
        vaultAddr,
        '1000',
      );
      expect(hash).toBe(validTxHash);
    });
  });

  describe('marketplace, factory, compliance, yield, and governance', () => {
    it('checks whether a marketplace listing is active and non-zero seller', async () => {
      (service as any).marketplaceContract = {
        getListing: jest.fn().mockResolvedValueOnce({
          seller: investorAddr,
          active: true,
        }),
      };
      await expect(service.isListingActive('lst-1')).resolves.toBe(true);

      (service as any).marketplaceContract = {
        getListing: jest.fn().mockResolvedValueOnce({
          seller: ethers.ZeroAddress,
          active: true,
        }),
      };
      await expect(service.isListingActive('lst-2')).resolves.toBe(false);
    });

    it('links factory deployers when unconfigured and deploys asset pod with governance token link', async () => {
      const factoryTx = {
        hash: validTxHash,
        wait: jest.fn().mockResolvedValue({ status: 1 }),
      };

      const factoryIface = new ethers.Interface([
        'event AssetPodDeployed(address indexed tokenAddress, address indexed treasuryAddress, address indexed governanceAddress)',
      ]);
      const podLog = factoryIface.encodeEventLog(
        factoryIface.getEvent('AssetPodDeployed')!,
        [rwaTokenAddr, vaultAddr, govAddr],
      );

      const deployTx = {
        hash: validTxHash,
        wait: jest.fn().mockResolvedValue({
          status: 1,
          logs: [
            {
              address: '0x9999999999999999999999999999999999999999',
              topics: podLog.topics,
              data: podLog.data,
            },
          ],
        }),
      };

      const linkTx = {
        hash: validTxHash,
        wait: jest.fn().mockResolvedValue({ status: 1 }),
      };

      (service as any).factoryContract = {
        interface: factoryIface,
        tokenDeployer: jest.fn().mockResolvedValue(ethers.ZeroAddress),
        govDeployer: jest.fn().mockResolvedValue(ethers.ZeroAddress),
        setDeployers: jest.fn().mockResolvedValue(factoryTx),
        getAddress: jest
          .fn()
          .mockResolvedValue('0x9999999999999999999999999999999999999999'),
        deployAssetWithBytecode: jest.fn().mockResolvedValue(deployTx),
      };

      jest.spyOn(ethers, 'Contract').mockImplementationOnce(
        () =>
          makeMockContract({
            token: jest.fn().mockResolvedValue(ethers.ZeroAddress),
            setToken: jest.fn().mockResolvedValue(linkTx),
          }) as any,
      );

      const deployed = await service.deployAssetContract(
        'Jeddah Tower',
        'JDT',
        '1000',
        'QmHash123',
        '0x8888888888888888888888888888888888888888',
        'prop-jeddah-1',
      );

      expect(deployed).toEqual({
        tokenAddress: rwaTokenAddr,
        treasuryAddress: vaultAddr,
        governanceAddress: govAddr,
      });
    });

    it('whitelists wallet when not yet clear to trade', async () => {
      const regTx = {
        hash: validTxHash,
        wait: jest.fn().mockResolvedValue({ status: 1 }),
      };
      (service as any).registryContract = {
        isClearToTrade: jest.fn().mockResolvedValueOnce(false),
        registerIdentity: jest.fn().mockResolvedValueOnce(regTx),
      };

      const res = await service.ensureWalletWhitelisted(investorAddr);
      expect(res).toBe(regTx);
    });

    it('rejects treasury token release when token is paused or vault balance is insufficient', async () => {
      jest.spyOn(ethers, 'Contract').mockImplementationOnce(
        () =>
          makeMockContract({
            paused: jest.fn().mockResolvedValue(true),
            balanceOf: jest
              .fn()
              .mockResolvedValue(1_000_000_000_000_000_000_000n),
          }) as any,
      );

      await expect(
        service.transferFromTreasuryVault(
          rwaTokenAddr,
          vaultAddr,
          investorAddr,
          '10',
        ),
      ).rejects.toThrow(/Asset token is paused/);

      jest.spyOn(ethers, 'Contract').mockImplementationOnce(
        () =>
          makeMockContract({
            paused: jest.fn().mockResolvedValue(false),
            balanceOf: jest.fn().mockResolvedValue(100n),
          }) as any,
      );

      await expect(
        service.transferFromTreasuryVault(
          rwaTokenAddr,
          vaultAddr,
          investorAddr,
          '10',
        ),
      ).rejects.toThrow(/TreasuryVault balance insufficient/);
    });

    it('records yield and anchors Merkle root using bytes32 batch ID', async () => {
      const yieldTx = {
        hash: validTxHash,
        wait: jest.fn().mockResolvedValue({ status: 1 }),
      };
      const merkleTx = {
        hash: validTxHash,
        wait: jest.fn().mockResolvedValue({
          status: 1,
          transactionHash: validTxHash,
        }),
      };

      (service as any).yieldNotaryContract = {
        recordYield: jest.fn().mockResolvedValueOnce(yieldTx),
        recordYieldWithMerkle: jest.fn().mockResolvedValueOnce(merkleTx),
      };

      await service.recordYieldOnChain('batch-q4', vaultAddr, '5000000');
      expect(
        (service as any).yieldNotaryContract.recordYield,
      ).toHaveBeenCalledWith(ethers.id('batch-q4'), vaultAddr, 5000000n);

      const merkleReceipt = await service.recordYieldWithMerkleOnChain(
        'batch-q4',
        vaultAddr,
        '0xbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb',
        '5000000',
      );
      expect(merkleReceipt.status).toBe(1);
    });

    it('treats already-paused governance liquidation gracefully', async () => {
      jest.spyOn(ethers, 'Contract').mockImplementationOnce(
        () =>
          makeMockContract({
            emergencyLiquidate: jest
              .fn()
              .mockRejectedValueOnce({ message: 'EnforcedPause()' }),
          }) as any,
      );

      const res = await service.triggerLiquidationOnChain(govAddr);
      expect(res).toEqual({
        alreadyLiquidated: true,
        governanceAddress: govAddr,
      });
    });

    it('reads price band bounds from oracle contract', async () => {
      jest.spyOn(ethers, 'Contract').mockImplementationOnce(
        () =>
          makeMockContract({
            getPriceBand: jest
              .fn()
              .mockResolvedValueOnce([90_000_000n, 110_000_000n]),
          }) as any,
      );

      const band = await service.getPriceBand(rwaTokenAddr);
      expect(band).toEqual({ min: 90_000_000n, max: 110_000_000n });
    });
  });
});
