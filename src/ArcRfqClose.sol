// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {SafeERC20} from "@openzeppelin/contracts/token/ERC20/utils/SafeERC20.sol";
import {EIP712} from "@openzeppelin/contracts/utils/cryptography/EIP712.sol";
import {SignatureChecker} from "@openzeppelin/contracts/utils/cryptography/SignatureChecker.sol";
import {ReentrancyGuard} from "@openzeppelin/contracts/utils/ReentrancyGuard.sol";

interface IRfqSpoke {
    // ABI layout of Aave V4 ISpoke.Reserve.
    struct Reserve {
        address underlying;
        address hub;
        uint16 assetId;
        uint8 decimals;
        uint24 collateralRisk;
        uint8 flags;
        uint32 dynamicConfigKey;
    }

    function getReserve(uint256 reserveId) external view returns (Reserve memory);
    function isPositionManagerActive(address manager) external view returns (bool);
    function getUserTotalDebt(uint256 reserveId, address owner) external view returns (uint256);
}

interface IRfqPositionManager {
    function isSpokeRegistered(address spoke) external view returns (bool);
}

interface IRfqGiver is IRfqPositionManager {
    function repayOnBehalfOf(address spoke, uint256 reserveId, uint256 amount, address owner)
        external
        returns (uint256 shares, uint256 assets);
}

interface IRfqTaker is IRfqPositionManager {
    function withdrawOnBehalfOf(address spoke, uint256 reserveId, uint256 amount, address owner)
        external
        returns (uint256 shares, uint256 assets);
}

/// @notice Closes one USDC debt reserve and sells a fixed amount of cirBTC.
/// @dev Deployment must use the matching tokens, reserves and managers for one Spoke.
contract ArcRfqClose is EIP712, ReentrancyGuard {
    using SafeERC20 for IERC20;

    struct Quote {
        address buyer;
        address owner;
        address collateralRecipient;
        uint256 usdcIn;
        uint256 collateralOut;
        uint256 nonce;
        uint256 deadline;
    }

    struct OwnerLimits {
        uint256 minUsdcIn;
        uint256 minDebtReduction;
        uint256 maxCollateralOut;
    }

    bytes32 private constant QUOTE_TYPEHASH = keccak256(
        "Quote(address buyer,address owner,address collateralRecipient,uint256 usdcIn,uint256 collateralOut,uint256 nonce,uint256 deadline)"
    );

    IERC20 public immutable usdc;
    IERC20 public immutable cirBtc;
    IRfqSpoke public immutable spoke;
    IRfqGiver public immutable giver;
    IRfqTaker public immutable taker;
    uint256 public immutable debtReserveId;
    uint256 public immutable collateralReserveId;

    mapping(address buyer => mapping(uint256 nonce => bool used)) public usedNonce;

    error InvalidConfiguration();
    error InvalidQuote();
    error WrongOwner();
    error ExpiredQuote();
    error NonceUnavailable();
    error InvalidSignature();
    error OwnerLimitsNotMet();
    error DebtOutsideQuote();
    error DebtNotClosed();
    error UnexpectedSettlement();

    event QuoteClosed(
        address indexed owner,
        address indexed buyer,
        uint256 indexed nonce,
        uint256 debtRepaid,
        uint256 usdcSurplus,
        uint256 collateralSold
    );

    constructor(
        IERC20 usdc_,
        IERC20 cirBtc_,
        IRfqSpoke spoke_,
        IRfqGiver giver_,
        IRfqTaker taker_,
        uint256 debtReserveId_,
        uint256 collateralReserveId_
    ) EIP712("Arc RFQ Close", "1") {
        if (
            address(usdc_).code.length == 0 || address(cirBtc_).code.length == 0 || address(spoke_).code.length == 0
                || address(giver_).code.length == 0 || address(taker_).code.length == 0 || usdc_ == cirBtc_
                || debtReserveId_ == collateralReserveId_
        ) revert InvalidConfiguration();
        IRfqSpoke.Reserve memory debtReserve = spoke_.getReserve(debtReserveId_);
        IRfqSpoke.Reserve memory collateralReserve = spoke_.getReserve(collateralReserveId_);
        if (
            debtReserve.underlying != address(usdc_) || debtReserve.decimals != 6
                || collateralReserve.underlying != address(cirBtc_) || collateralReserve.decimals != 8
                || !spoke_.isPositionManagerActive(address(giver_)) || !spoke_.isPositionManagerActive(address(taker_))
                || !giver_.isSpokeRegistered(address(spoke_)) || !taker_.isSpokeRegistered(address(spoke_))
        ) revert InvalidConfiguration();
        usdc = usdc_;
        cirBtc = cirBtc_;
        spoke = spoke_;
        giver = giver_;
        taker = taker_;
        debtReserveId = debtReserveId_;
        collateralReserveId = collateralReserveId_;
    }

    function quoteDigest(Quote calldata quote) public view returns (bytes32) {
        return _hashTypedDataV4(keccak256(abi.encode(QUOTE_TYPEHASH, quote)));
    }

    function cancelNonce(uint256 nonce) external nonReentrant {
        if (usedNonce[msg.sender][nonce]) revert NonceUnavailable();
        usedNonce[msg.sender][nonce] = true;
    }

    function close(Quote calldata quote, OwnerLimits calldata limits, bytes calldata signature) external nonReentrant {
        if (msg.sender != quote.owner) revert WrongOwner();
        if (
            quote.buyer == address(0) || quote.collateralRecipient == address(0)
                || quote.collateralRecipient == address(this) || quote.usdcIn == 0 || quote.collateralOut == 0
        ) revert InvalidQuote();
        if (block.timestamp > quote.deadline) revert ExpiredQuote();
        if (usedNonce[quote.buyer][quote.nonce]) revert NonceUnavailable();
        if (quote.usdcIn < limits.minUsdcIn || quote.collateralOut > limits.maxCollateralOut) {
            revert OwnerLimitsNotMet();
        }
        if (!SignatureChecker.isValidSignatureNow(quote.buyer, quoteDigest(quote), signature)) {
            revert InvalidSignature();
        }

        uint256 debt = spoke.getUserTotalDebt(debtReserveId, quote.owner);
        if (debt == 0 || debt == type(uint256).max || debt > quote.usdcIn || debt < limits.minDebtReduction) {
            revert DebtOutsideQuote();
        }

        usedNonce[quote.buyer][quote.nonce] = true;
        uint256 repaid = _repay(quote, debt);
        _deliverCollateral(quote);
        emit QuoteClosed(quote.owner, quote.buyer, quote.nonce, repaid, quote.usdcIn - repaid, quote.collateralOut);
    }

    function _repay(Quote calldata quote, uint256 debt) private returns (uint256 repaid) {
        uint256 startingBalance = usdc.balanceOf(address(this));
        uint256 buyerBalance = usdc.balanceOf(quote.buyer);
        usdc.safeTransferFrom(quote.buyer, address(this), quote.usdcIn);
        if (
            usdc.balanceOf(address(this)) != startingBalance + quote.usdcIn
                || buyerBalance != usdc.balanceOf(quote.buyer) + quote.usdcIn
        ) revert UnexpectedSettlement();

        usdc.forceApprove(address(giver), debt);
        (, repaid) = giver.repayOnBehalfOf(address(spoke), debtReserveId, debt, quote.owner);
        usdc.forceApprove(address(giver), 0);
        if (spoke.getUserTotalDebt(debtReserveId, quote.owner) != 0) revert DebtNotClosed();
        if (repaid != debt) revert UnexpectedSettlement();

        uint256 surplus = quote.usdcIn - repaid;
        if (surplus != 0) {
            uint256 ownerBalance = usdc.balanceOf(quote.owner);
            usdc.safeTransfer(quote.owner, surplus);
            if (usdc.balanceOf(quote.owner) != ownerBalance + surplus) revert UnexpectedSettlement();
        }
        if (usdc.balanceOf(address(this)) != startingBalance) revert UnexpectedSettlement();
    }

    function _deliverCollateral(Quote calldata quote) private {
        uint256 startingBalance = cirBtc.balanceOf(address(this));
        (, uint256 withdrawn) =
            taker.withdrawOnBehalfOf(address(spoke), collateralReserveId, quote.collateralOut, quote.owner);

        if (withdrawn != quote.collateralOut || cirBtc.balanceOf(address(this)) != startingBalance + withdrawn) {
            revert UnexpectedSettlement();
        }
        uint256 recipientBalance = cirBtc.balanceOf(quote.collateralRecipient);
        cirBtc.safeTransfer(quote.collateralRecipient, withdrawn);
        if (
            cirBtc.balanceOf(address(this)) != startingBalance
                || cirBtc.balanceOf(quote.collateralRecipient) != recipientBalance + withdrawn
        ) revert UnexpectedSettlement();
    }
}
