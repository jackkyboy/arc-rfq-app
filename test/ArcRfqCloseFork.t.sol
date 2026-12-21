// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {ArcRfqClose, IRfqSpoke, IRfqGiver, IRfqTaker} from "../src/ArcRfqClose.sol";

interface ArcForkVm {
    function envOr(string calldata name, string calldata fallbackValue) external view returns (string memory);
    function skip(bool skipTest) external;
    function createSelectFork(string calldata rpcUrl, uint256 blockNumber) external returns (uint256);
}

interface ArcForkSpoke {
    function isPositionManagerActive(address manager) external view returns (bool);
    function getReserveId(address hub, uint256 assetId) external view returns (uint256);
}

interface ArcForkHub {
    function getAssetId(address underlying) external view returns (uint256);
}

interface ArcForkToken {
    function balanceOf(address account) external view returns (uint256);
}

contract ArcRfqCloseForkTest {
    ArcForkVm private constant vm = ArcForkVm(address(uint160(uint256(keccak256("hevm cheat code")))));
    uint256 private constant FORK_BLOCK = 37_547_039;
    ArcForkSpoke private constant SPOKE = ArcForkSpoke(0xB843bdC3a87A05E77E07Df9FE48928b3A34b134d);
    ArcForkHub private constant HUB = ArcForkHub(0x17288dfc86205301064577b98B02b81017e6F79C);
    address private constant GIVER = 0x01Da80Eef3004ebbF90b7637B1De7fF30fBc7cf1;
    address private constant TAKER = 0xe9fae1C386c6f45B1fb3C3Ef01aDE424DAd4bCcF;
    ArcForkToken private constant USDC = ArcForkToken(0x3600000000000000000000000000000000000000);
    address private constant CIR_BTC = 0x171A4217b86A807A64eB94757Db6849fb4bDbAA0;

    function setUp() public {
        string memory rpcUrl = vm.envOr("ARC_RPC_URL", string(""));
        vm.skip(bytes(rpcUrl).length == 0);
        vm.createSelectFork(rpcUrl, FORK_BLOCK);
        require(block.chainid == 5042, "wrong chain");
    }

    function test_PositionManagersAreActive() public view {
        require(GIVER.code.length != 0 && TAKER.code.length != 0, "missing manager bytecode");
        require(SPOKE.isPositionManagerActive(GIVER), "Giver inactive");
        require(SPOKE.isPositionManagerActive(TAKER), "Taker inactive");
    }

    function test_ReserveIdsMatchArcMainSpoke() public view {
        require(SPOKE.getReserveId(address(HUB), HUB.getAssetId(address(USDC))) == 0, "wrong USDC reserve");
        require(SPOKE.getReserveId(address(HUB), HUB.getAssetId(CIR_BTC)) == 2, "wrong cirBTC reserve");
    }

    function test_DeploysAgainstArcMainSpokeConfiguration() public {
        ArcRfqClose settlement = new ArcRfqClose(
            IERC20(address(USDC)), IERC20(CIR_BTC), IRfqSpoke(address(SPOKE)), IRfqGiver(GIVER), IRfqTaker(TAKER), 0, 2
        );
        require(address(settlement.spoke()) == address(SPOKE), "wrong settlement spoke");
    }

    function test_UsdcBalanceReadsAgree() public view {
        // This checks reads only. Arc's native USDC transfer precompile is not emulated by stock Forge.
        uint256 normalizedNativeBalance = address(HUB).balance / 1e12;
        require(normalizedNativeBalance != 0, "missing USDC fixture");
        require(USDC.balanceOf(address(HUB)) == normalizedNativeBalance, "USDC balance mismatch");
    }
}
