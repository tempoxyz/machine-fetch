// SPDX-License-Identifier: MIT
pragma solidity ^0.8.30;

/// @notice Local-only mintable token with real EIP-3009 signature verification and replay protection.
contract LocalToken {
    string public name;
    string public symbol;
    uint8 public constant decimals = 6;
    mapping(address => uint256) public balanceOf;
    mapping(address => mapping(address => uint256)) public allowance;
    mapping(address => mapping(bytes32 => bool)) public authorizationState;
    bytes32 public immutable DOMAIN_SEPARATOR;
    bytes32 constant TRANSFER_TYPEHASH = keccak256("TransferWithAuthorization(address from,address to,uint256 value,uint256 validAfter,uint256 validBefore,bytes32 nonce)");
    event Transfer(address indexed from, address indexed to, uint256 value);
    event Approval(address indexed owner, address indexed spender, uint256 value);

    constructor(string memory name_, string memory symbol_) {
        name = name_; symbol = symbol_;
        DOMAIN_SEPARATOR = keccak256(abi.encode(
            keccak256("EIP712Domain(string name,string version,uint256 chainId,address verifyingContract)"),
            keccak256(bytes(name_)), keccak256("2"), block.chainid, address(this)
        ));
    }
    function mint(address to, uint256 value) external {
        balanceOf[to] += value;
        emit Transfer(address(0), to, value);
    }
    function approve(address spender, uint256 value) external returns (bool) {
        allowance[msg.sender][spender] = value;
        emit Approval(msg.sender, spender, value);
        return true;
    }
    function transfer(address to, uint256 value) external returns (bool) {
        move(msg.sender, to, value); return true;
    }
    function transferFrom(address from, address to, uint256 value) external returns (bool) {
        allowance[from][msg.sender] -= value;
        move(from, to, value); return true;
    }
    function transferWithAuthorization(address from, address to, uint256 value, uint256 validAfter, uint256 validBefore, bytes32 nonce, uint8 v, bytes32 r, bytes32 s) external {
        require(block.timestamp > validAfter && block.timestamp < validBefore, "authorization time");
        require(!authorizationState[from][nonce], "authorization used");
        bytes32 digest = keccak256(abi.encodePacked("\x19\x01", DOMAIN_SEPARATOR,
            keccak256(abi.encode(TRANSFER_TYPEHASH, from, to, value, validAfter, validBefore, nonce))));
        require(from != address(0) && ecrecover(digest, v, r, s) == from, "invalid signature");
        authorizationState[from][nonce] = true;
        move(from, to, value);
    }
    function move(address from, address to, uint256 value) internal {
        balanceOf[from] -= value; balanceOf[to] += value;
        emit Transfer(from, to, value);
    }
}

interface Pool {
    function token0() external view returns (address);
    function token1() external view returns (address);
    function mint(address, int24, int24, uint128, bytes calldata) external returns (uint256, uint256);
}

/// @notice Supplies funded inventory to a real Uniswap V3 pool on the disposable local chain.
contract LocalLiquidity {
    Pool public immutable pool;
    constructor(address pool_) { pool = Pool(pool_); }
    function seed() external { pool.mint(address(this), -1000, 1000, 1e12, ""); }
    function uniswapV3MintCallback(uint256 amount0, uint256 amount1, bytes calldata) external {
        require(msg.sender == address(pool), "wrong pool");
        LocalToken(pool.token0()).transfer(msg.sender, amount0);
        LocalToken(pool.token1()).transfer(msg.sender, amount1);
    }
}

interface TransferFrom {
    function transferFrom(address from, address to, uint256 value) external returns (bool);
}

/// @notice Local stand-in for LZEndpointDollar: wraps a token 1:1 into the messaging-fee token.
contract LocalFeeWrapper {
    mapping(address => uint256) public balanceOf;
    mapping(address => mapping(address => uint256)) public allowance;

    function wrap(address token, address to, uint256 amount) external {
        require(TransferFrom(token).transferFrom(msg.sender, address(this), amount), "transfer failed");
        balanceOf[to] += amount;
    }

    function approve(address spender, uint256 amount) external returns (bool) {
        allowance[msg.sender][spender] = amount;
        return true;
    }

    function transferFrom(address from, address to, uint256 amount) external returns (bool) {
        allowance[from][msg.sender] -= amount;
        balanceOf[from] -= amount;
        balanceOf[to] += amount;
        return true;
    }
}

/// @notice Local stand-in for a Stargate OFT on Tempo: takes the token and the wrapped fee, charges
/// `feeBps` of the amount, and emits Stargate's `OFTSent` with the recipient for an off-chain
/// stand-in to deliver.
contract LocalStargate {
    struct SendParam {
        uint32 dstEid;
        bytes32 to;
        uint256 amountLD;
        uint256 minAmountLD;
        bytes extraOptions;
        bytes composeMsg;
        bytes oftCmd;
    }
    struct MessagingFee { uint256 nativeFee; uint256 lzTokenFee; }
    struct OFTLimit { uint256 minAmountLD; uint256 maxAmountLD; }
    struct OFTFeeDetail { int256 feeAmountLD; string description; }
    struct OFTReceipt { uint256 amountSentLD; uint256 amountReceivedLD; }

    address public immutable token;
    address public immutable feeWrapper;
    uint256 public immutable feeBps;
    uint256 public immutable nativeFee;
    uint256 private sends;

    event OFTSent(
        bytes32 indexed guid, uint32 dstEid, address indexed fromAddress, uint256 amountSentLD, uint256 amountReceivedLD
    );
    /// @notice The recipient of a send, which `OFTSent` does not carry.
    event Recipient(bytes32 indexed guid, bytes32 to);

    constructor(address token_, address feeWrapper_, uint256 feeBps_, uint256 nativeFee_) {
        token = token_; feeWrapper = feeWrapper_; feeBps = feeBps_; nativeFee = nativeFee_;
    }

    function received(uint256 amountLD) internal view returns (uint256) {
        return amountLD - (amountLD * feeBps) / 10_000;
    }

    function quoteOFT(SendParam calldata p)
        external view returns (OFTLimit memory, OFTFeeDetail[] memory, OFTReceipt memory)
    {
        OFTFeeDetail[] memory fees = new OFTFeeDetail[](1);
        fees[0] = OFTFeeDetail(-int256(p.amountLD - received(p.amountLD)), "protocol fee");
        return (OFTLimit(1, type(uint128).max), fees, OFTReceipt(p.amountLD, received(p.amountLD)));
    }

    function quoteSend(SendParam calldata, bool) external view returns (MessagingFee memory) {
        return MessagingFee(nativeFee, 0);
    }

    function sendToken(SendParam calldata p, MessagingFee calldata fee, address) external payable {
        require(fee.nativeFee >= nativeFee && fee.lzTokenFee == 0, "fee too low");
        require(LocalFeeWrapper(feeWrapper).transferFrom(msg.sender, address(this), fee.nativeFee), "fee failed");
        require(TransferFrom(token).transferFrom(msg.sender, address(this), p.amountLD), "transfer failed");
        uint256 amount = received(p.amountLD);
        require(amount >= p.minAmountLD, "slippage");
        bytes32 guid = keccak256(abi.encode(address(this), ++sends));
        emit OFTSent(guid, p.dstEid, msg.sender, p.amountLD, amount);
        emit Recipient(guid, p.to);
    }
}
