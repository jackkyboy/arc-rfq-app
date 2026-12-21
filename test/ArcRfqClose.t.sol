// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import {ERC20} from "@openzeppelin/contracts/token/ERC20/ERC20.sol";
import {ArcRfqClose, IRfqSpoke, IRfqGiver, IRfqTaker} from "../src/ArcRfqClose.sol";

interface Vm {
    function addr(uint256 privateKey) external returns (address);
    function sign(uint256 privateKey, bytes32 digest) external returns (uint8, bytes32, bytes32);
    function prank(address sender) external;
    function warp(uint256 timestamp) external;
    function chainId(uint256 chainId_) external;
    function expectRevert(bytes4 selector) external;
    function expectRevert(bytes calldata reason) external;
}

contract MockToken is ERC20 {
    uint8 private immutable tokenDecimals;
    address private shortRecipient;

    constructor(string memory symbol_, uint8 decimals_) ERC20(symbol_, symbol_) {
        tokenDecimals = decimals_;
    }

    function decimals() public view override returns (uint8) {
        return tokenDecimals;
    }

    function mint(address account, uint256 amount) external {
        _mint(account, amount);
    }

    function setShortRecipient(address recipient) external {
        shortRecipient = recipient;
    }

    function _update(address from, address to, uint256 value) internal override {
        if (shortRecipient != address(0) && to == shortRecipient && from != address(0) && value > 0) {
            super._update(from, address(0), 1);
            value -= 1;
        }
        super._update(from, to, value);
    }
}

contract MockMarket is IRfqSpoke, IRfqGiver, IRfqTaker {
    MockToken private immutable usdc;
    MockToken private immutable collateral;
    mapping(uint256 => mapping(address => uint256)) private debts;
    mapping(address => uint256) public withdrawAllowance;
    bool public capWithdrawal;
    bool public paused;
    bool public capRepayment;
    bool public misreportRepayment;
    bool public injectRepaymentResidual;
    bool public managersInactive;
    bool public spokeUnregistered;

    error InsufficientWithdrawalAllowance();
    error ReservePaused();

    constructor(MockToken usdc_, MockToken collateral_) {
        usdc = usdc_;
        collateral = collateral_;
    }

    function setDebt(address owner, uint256 amount) external {
        debts[0][owner] = amount;
    }

    function setOtherDebt(address owner, uint256 amount) external {
        debts[2][owner] = amount;
    }

    function debt(address owner) external view returns (uint256) {
        return debts[0][owner];
    }

    function getReserve(uint256 reserveId) external view returns (Reserve memory) {
        require(reserveId < 2, "unlisted");
        MockToken token = reserveId == 0 ? usdc : collateral;
        return Reserve(address(token), address(this), uint16(reserveId), token.decimals(), 0, 0, 0);
    }

    function isPositionManagerActive(address manager) external view returns (bool) {
        return manager == address(this) && !managersInactive;
    }

    function isSpokeRegistered(address spoke) external view returns (bool) {
        return spoke == address(this) && !spokeUnregistered;
    }

    function setUnavailableManagers(bool inactive, bool unregistered) external {
        managersInactive = inactive;
        spokeUnregistered = unregistered;
    }

    function pauseWithdrawal() external {
        paused = true;
    }

    function setRepaymentBehavior(bool cap, bool misreport) external {
        capRepayment = cap;
        misreportRepayment = misreport;
    }

    function setInjectRepaymentResidual() external {
        injectRepaymentResidual = true;
    }

    function approveWithdrawal(uint256 amount) external {
        withdrawAllowance[msg.sender] = amount;
    }

    function setCapWithdrawal() external {
        capWithdrawal = true;
    }

    function getUserTotalDebt(uint256 reserveId, address owner) external view returns (uint256) {
        return debts[reserveId][owner];
    }

    function repayOnBehalfOf(address, uint256 reserveId, uint256 amount, address owner)
        external
        returns (uint256, uint256)
    {
        uint256 paid = capRepayment ? amount - 1 : amount;
        usdc.transferFrom(msg.sender, address(this), paid);
        debts[reserveId][owner] -= paid;
        if (injectRepaymentResidual) usdc.mint(msg.sender, 1);
        return (paid, misreportRepayment ? paid - 1 : paid);
    }

    function withdrawOnBehalfOf(address, uint256, uint256 amount, address owner) external returns (uint256, uint256) {
        if (paused) revert ReservePaused();
        if (withdrawAllowance[owner] < amount) revert InsufficientWithdrawalAllowance();
        withdrawAllowance[owner] -= amount;
        uint256 withdrawn = capWithdrawal ? amount - 1 : amount;
        collateral.transfer(msg.sender, withdrawn);
        return (withdrawn, withdrawn);
    }
}

contract ArcRfqCloseTest {
    Vm private constant vm = Vm(address(uint160(uint256(keccak256("hevm cheat code")))));
    uint256 private constant BUYER_KEY = 0xB0B;
    uint256 private constant PRICE = 1_010e6;
    uint256 private constant SOLD = 2_000_000;
    uint256 private constant MIN_DEBT = 1_000e6;
    address private constant OWNER = address(0xA11CE);
    address private constant RECIPIENT = address(0xCAFE);

    MockToken private usdc;
    MockToken private collateral;
    MockMarket private market;
    ArcRfqClose private settlement;
    address private buyer;

    function setUp() public {
        buyer = vm.addr(BUYER_KEY);
        usdc = new MockToken("USDC", 6);
        collateral = new MockToken("cirBTC", 8);
        market = new MockMarket(usdc, collateral);
        settlement = new ArcRfqClose(usdc, collateral, market, market, market, 0, 1);

        market.setDebt(OWNER, 1_003e6);
        collateral.mint(address(market), 1e8);
        usdc.mint(buyer, PRICE);

        vm.prank(buyer);
        usdc.approve(address(settlement), PRICE);
        vm.prank(OWNER);
        market.approveWithdrawal(SOLD);
    }

    function testFuzz_SettlesWithinSignedLimits(uint32 offset, uint64 existingUsdc, uint64 existingCollateral) public {
        uint256 liveDebt = MIN_DEBT + uint256(offset) % (PRICE - MIN_DEBT + 1);
        market.setDebt(OWNER, liveDebt);
        usdc.mint(address(settlement), existingUsdc);
        collateral.mint(address(settlement), existingCollateral);

        ArcRfqClose.Quote memory q = _quote();
        bytes memory signature = _sign(q);
        vm.prank(OWNER);
        settlement.close(q, _limits(), signature);

        require(market.debt(OWNER) == 0, "debt remains");
        require(usdc.balanceOf(address(market)) == liveDebt, "wrong repayment");
        require(liveDebt >= MIN_DEBT, "debt reduction too small");
        require(usdc.balanceOf(buyer) == 0, "wrong buyer debit");
        require(usdc.balanceOf(OWNER) == PRICE - liveDebt, "wrong surplus");
        require(collateral.balanceOf(RECIPIENT) == SOLD, "wrong collateral");
        require(collateral.balanceOf(address(market)) == 1e8 - SOLD, "excess collateral withdrawn");
        require(usdc.balanceOf(address(settlement)) == existingUsdc, "existing USDC changed");
        require(collateral.balanceOf(address(settlement)) == existingCollateral, "existing collateral changed");
        require(usdc.allowance(address(settlement), address(market)) == 0, "approval left");
        require(settlement.usedNonce(buyer, q.nonce), "nonce unused");
    }

    function test_DebtExceedsQuoteByOneUnit() public {
        market.setDebt(OWNER, PRICE + 1);
        _expectFailure(_quote(), _limits(), ArcRfqClose.DebtOutsideQuote.selector);
        _assertNoSettlement(PRICE + 1);
    }

    function test_DebtBelowOwnerMinimum() public {
        market.setDebt(OWNER, MIN_DEBT - 1);
        _expectFailure(_quote(), _limits(), ArcRfqClose.DebtOutsideQuote.selector);
        _assertNoSettlement(MIN_DEBT - 1);
    }

    function test_WithdrawAllowanceTooSmallRollsBackRepayAndNonce() public {
        vm.prank(OWNER);
        market.approveWithdrawal(SOLD - 1);
        _expectFailure(_quote(), _limits(), MockMarket.InsufficientWithdrawalAllowance.selector);
        _assertNoSettlement(1_003e6);
    }

    function test_ShortWithdrawalRollsBackRepayAndNonce() public {
        market.setCapWithdrawal();
        _expectFailure(_quote(), _limits(), ArcRfqClose.UnexpectedSettlement.selector);
        _assertNoSettlement(1_003e6);
    }

    function test_BuyerCancelledQuote() public {
        vm.prank(buyer);
        settlement.cancelNonce(1);
        _expectFailure(_quote(), _limits(), ArcRfqClose.NonceUnavailable.selector);
    }

    function test_RejectsInvalidConstructorBaseConfiguration() public {
        vm.expectRevert(ArcRfqClose.InvalidConfiguration.selector);
        new ArcRfqClose(MockToken(address(0)), collateral, market, market, market, 0, 1);

        vm.expectRevert(ArcRfqClose.InvalidConfiguration.selector);
        new ArcRfqClose(usdc, collateral, market, IRfqGiver(OWNER), market, 0, 1);

        vm.expectRevert(ArcRfqClose.InvalidConfiguration.selector);
        new ArcRfqClose(usdc, usdc, market, market, market, 0, 1);

        vm.expectRevert(ArcRfqClose.InvalidConfiguration.selector);
        new ArcRfqClose(usdc, collateral, market, market, market, 0, 0);
    }

    function test_DuplicateNonceCancellationIsAccountScoped() public {
        vm.prank(buyer);
        settlement.cancelNonce(9);
        vm.expectRevert(ArcRfqClose.NonceUnavailable.selector);
        vm.prank(buyer);
        settlement.cancelNonce(9);
        require(settlement.usedNonce(buyer, 9), "buyer nonce changed");
        require(!settlement.usedNonce(OWNER, 9), "owner nonce consumed");
        vm.prank(OWNER);
        settlement.cancelNonce(9);
        require(settlement.usedNonce(OWNER, 9), "owner could not cancel own nonce");
    }

    function test_RejectsInvalidQuoteFieldsBeforeSettlement() public {
        ArcRfqClose.Quote memory q = _quote();
        q.buyer = address(0);
        _expectFailure(q, _limits(), ArcRfqClose.InvalidQuote.selector);
        q = _quote();
        q.collateralRecipient = address(0);
        _expectFailure(q, _limits(), ArcRfqClose.InvalidQuote.selector);
        q.collateralRecipient = address(settlement);
        _expectFailure(q, _limits(), ArcRfqClose.InvalidQuote.selector);
        q = _quote();
        q.usdcIn = 0;
        _expectFailure(q, _limits(), ArcRfqClose.InvalidQuote.selector);
        q = _quote();
        q.collateralOut = 0;
        _expectFailure(q, _limits(), ArcRfqClose.InvalidQuote.selector);
        _assertNoSettlement(1_003e6);
    }

    function test_UnexpectedUsdcResidualRollsBackWithExistingBalance() public {
        usdc.mint(address(settlement), 77);
        market.setInjectRepaymentResidual();
        _expectFailure(_quote(), _limits(), ArcRfqClose.UnexpectedSettlement.selector);
        require(usdc.balanceOf(address(settlement)) == 77, "existing USDC changed");
        require(usdc.balanceOf(address(market)) == 0, "repayment was not rolled back");
        require(usdc.balanceOf(OWNER) == 0, "surplus was not rolled back");
        require(usdc.allowance(address(settlement), address(market)) == 0, "approval left");
        _assertNoSettlement(1_003e6);
    }

    function test_RejectsReplayAfterSettlement() public {
        ArcRfqClose.Quote memory q = _quote();
        bytes memory signature = _sign(q);
        vm.prank(OWNER);
        settlement.close(q, _limits(), signature);

        vm.expectRevert(ArcRfqClose.NonceUnavailable.selector);
        vm.prank(OWNER);
        settlement.close(q, _limits(), signature);
    }

    function test_QuoteExpiresBeforeSubmission() public {
        ArcRfqClose.Quote memory q = _quote();
        bytes memory signature = _sign(q);
        vm.warp(q.deadline + 1);

        vm.expectRevert(ArcRfqClose.ExpiredQuote.selector);
        vm.prank(OWNER);
        settlement.close(q, _limits(), signature);
    }

    function test_RejectsDifferentChain() public {
        ArcRfqClose.Quote memory q = _quote();
        bytes memory signature = _sign(q);
        vm.chainId(block.chainid + 1);

        vm.expectRevert(ArcRfqClose.InvalidSignature.selector);
        vm.prank(OWNER);
        settlement.close(q, _limits(), signature);
    }

    function test_RejectsModifiedRecipient() public {
        ArcRfqClose.Quote memory q = _quote();
        bytes memory signature = _sign(q);
        q.collateralRecipient = address(0xBAD);

        vm.expectRevert(ArcRfqClose.InvalidSignature.selector);
        vm.prank(OWNER);
        settlement.close(q, _limits(), signature);
    }

    function test_RejectsModifiedAmounts() public {
        ArcRfqClose.Quote memory q = _quote();
        bytes memory signature = _sign(q);

        q.usdcIn += 1;
        vm.expectRevert(ArcRfqClose.InvalidSignature.selector);
        vm.prank(OWNER);
        settlement.close(q, _limits(), signature);

        q.usdcIn = PRICE;
        q.collateralOut -= 1;
        vm.expectRevert(ArcRfqClose.InvalidSignature.selector);
        vm.prank(OWNER);
        settlement.close(q, _limits(), signature);
    }

    function test_RejectsWrongCaller() public {
        ArcRfqClose.Quote memory q = _quote();
        bytes memory signature = _sign(q);

        vm.expectRevert(ArcRfqClose.WrongOwner.selector);
        vm.prank(RECIPIENT);
        settlement.close(q, _limits(), signature);
    }

    function test_RejectsPriceBelowOwnerLimit() public {
        ArcRfqClose.OwnerLimits memory limits = _limits();
        limits.minUsdcIn = PRICE + 1;
        _expectFailure(_quote(), limits, ArcRfqClose.OwnerLimitsNotMet.selector);
    }

    function test_RejectsCollateralAboveOwnerLimit() public {
        ArcRfqClose.OwnerLimits memory limits = _limits();
        limits.maxCollateralOut = SOLD - 1;
        _expectFailure(_quote(), limits, ArcRfqClose.OwnerLimitsNotMet.selector);
    }

    function test_BuyerAllowanceRevoked() public {
        vm.prank(buyer);
        usdc.approve(address(settlement), 0);
        ArcRfqClose.Quote memory q = _quote();
        bytes memory signature = _sign(q);
        vm.expectRevert(
            abi.encodeWithSignature(
                "ERC20InsufficientAllowance(address,uint256,uint256)", address(settlement), 0, PRICE
            )
        );
        vm.prank(OWNER);
        settlement.close(q, _limits(), signature);
        _assertNoSettlement(1_003e6);
    }

    function test_RejectsSwappedReserves() public {
        vm.expectRevert(ArcRfqClose.InvalidConfiguration.selector);
        new ArcRfqClose(usdc, collateral, market, market, market, 1, 0);
    }

    function test_RejectsInactivePositionManagerAtDeployment() public {
        market.setUnavailableManagers(true, false);
        vm.expectRevert(ArcRfqClose.InvalidConfiguration.selector);
        new ArcRfqClose(usdc, collateral, market, market, market, 0, 1);
    }

    function test_RejectsUnregisteredSpokeAtDeployment() public {
        market.setUnavailableManagers(false, true);
        vm.expectRevert(ArcRfqClose.InvalidConfiguration.selector);
        new ArcRfqClose(usdc, collateral, market, market, market, 0, 1);
    }

    function test_SignatureCannotBeUsedOnAnotherSettlement() public {
        ArcRfqClose another = new ArcRfqClose(usdc, collateral, market, market, market, 0, 1);
        ArcRfqClose.Quote memory q = _quote();
        bytes memory signature = _sign(q);
        vm.expectRevert(ArcRfqClose.InvalidSignature.selector);
        vm.prank(OWNER);
        another.close(q, _limits(), signature);
    }

    function test_ClosesSelectedDebtOnly() public {
        market.setOtherDebt(OWNER, 250e6);
        ArcRfqClose.Quote memory q = _quote();
        bytes memory signature = _sign(q);
        vm.prank(OWNER);
        settlement.close(q, _limits(), signature);
        require(market.debt(OWNER) == 0, "selected debt remains");
        require(market.getUserTotalDebt(2, OWNER) == 250e6, "unrelated debt moved");
    }

    function test_PausedWithdrawalRollsBack() public {
        market.pauseWithdrawal();
        _expectFailure(_quote(), _limits(), MockMarket.ReservePaused.selector);
        _assertNoSettlement(1_003e6);
    }

    function test_RevertsIfBuyerTransferCreditsLessThanPrice() public {
        usdc.setShortRecipient(address(settlement));
        _expectFailure(_quote(), _limits(), ArcRfqClose.UnexpectedSettlement.selector);
        _assertNoSettlement(1_003e6);
    }

    function test_RevertsIfDebtRemainsAfterRepayment() public {
        market.setRepaymentBehavior(true, false);
        _expectFailure(_quote(), _limits(), ArcRfqClose.DebtNotClosed.selector);
        _assertNoSettlement(1_003e6);
    }

    function test_RevertsIfReportedRepaymentDiffersFromDebt() public {
        market.setRepaymentBehavior(false, true);
        _expectFailure(_quote(), _limits(), ArcRfqClose.UnexpectedSettlement.selector);
        _assertNoSettlement(1_003e6);
    }

    function test_RevertsIfOwnerReceivesLessThanSurplus() public {
        usdc.setShortRecipient(OWNER);
        _expectFailure(_quote(), _limits(), ArcRfqClose.UnexpectedSettlement.selector);
        _assertNoSettlement(1_003e6);
    }

    function test_RevertsIfRecipientReceivesLessThanSold() public {
        collateral.setShortRecipient(RECIPIENT);
        _expectFailure(_quote(), _limits(), ArcRfqClose.UnexpectedSettlement.selector);
        _assertNoSettlement(1_003e6);
    }

    function _quote() private view returns (ArcRfqClose.Quote memory) {
        return ArcRfqClose.Quote(buyer, OWNER, RECIPIENT, PRICE, SOLD, 1, block.timestamp + 300);
    }

    function _limits() private pure returns (ArcRfqClose.OwnerLimits memory) {
        return ArcRfqClose.OwnerLimits(PRICE, MIN_DEBT, SOLD);
    }

    function _sign(ArcRfqClose.Quote memory q) private returns (bytes memory) {
        bytes32 domain = keccak256(
            abi.encode(
                keccak256("EIP712Domain(string name,string version,uint256 chainId,address verifyingContract)"),
                keccak256("Arc RFQ Close"),
                keccak256("1"),
                block.chainid,
                address(settlement)
            )
        );
        bytes32 quoteHash = keccak256(
            abi.encode(
                keccak256(
                    "Quote(address buyer,address owner,address collateralRecipient,uint256 usdcIn,uint256 collateralOut,uint256 nonce,uint256 deadline)"
                ),
                q.buyer,
                q.owner,
                q.collateralRecipient,
                q.usdcIn,
                q.collateralOut,
                q.nonce,
                q.deadline
            )
        );
        bytes32 digest = keccak256(abi.encodePacked(hex"1901", domain, quoteHash));
        require(digest == settlement.quoteDigest(q), "EIP-712 digest mismatch");
        (uint8 v, bytes32 r, bytes32 s) = vm.sign(BUYER_KEY, digest);
        return abi.encodePacked(r, s, v);
    }

    function _expectFailure(ArcRfqClose.Quote memory q, ArcRfqClose.OwnerLimits memory limits, bytes4 errorSelector)
        private
    {
        bytes memory signature = _sign(q);
        vm.expectRevert(errorSelector);
        vm.prank(OWNER);
        settlement.close(q, limits, signature);
    }

    function _assertNoSettlement(uint256 originalDebt) private view {
        require(market.debt(OWNER) == originalDebt, "debt changed");
        require(usdc.balanceOf(buyer) == PRICE, "buyer debit remained");
        require(usdc.balanceOf(OWNER) == 0, "owner surplus remained");
        require(collateral.balanceOf(RECIPIENT) == 0, "collateral transferred");
        require(!settlement.usedNonce(buyer, 1), "nonce consumed");
        require(usdc.balanceOf(address(market)) == 0, "repayment not rolled back");
        require(collateral.balanceOf(address(market)) == 1e8, "collateral not rolled back");
    }
}
