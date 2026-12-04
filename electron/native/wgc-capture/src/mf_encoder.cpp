#include "mf_encoder.h"
#include <mfapi.h>
#include <mferror.h>
#include <codecapi.h>
#include <dxgicommon.h>
#include <wrl/implements.h>
#include <algorithm>
#include <cstdint>
#include <iostream>
#include <cstring>
#include "../../common/bt709_video.h"

#pragma comment(lib, "mfplat.lib")
#pragma comment(lib, "mfreadwrite.lib")
#pragma comment(lib, "mf.lib")
#pragma comment(lib, "mfuuid.lib")

class MFEncoder::GpuSampleRelease final : public Microsoft::WRL::RuntimeClass<
    Microsoft::WRL::RuntimeClassFlags<Microsoft::WRL::ClassicCom>, IMFAsyncCallback> {
public:
    explicit GpuSampleRelease(const std::shared_ptr<GpuNv12Surface>& surface) : surface_(surface) {}

    STDMETHODIMP GetParameters(DWORD*, DWORD*) override { return E_NOTIMPL; }

    STDMETHODIMP Invoke(IMFAsyncResult*) override {
        surface_.reset();
        return S_OK;
    }

private:
    std::shared_ptr<GpuNv12Surface> surface_;
};

static UINT32 calculateScreenRecordingBitrate(int width, int height, int fps) {
    constexpr uint64_t kFourKPixels = 3840ULL * 2160ULL;
    constexpr uint64_t kQhdPixels = 2560ULL * 1440ULL;
    constexpr UINT32 kBitrate4K = 45000000;
    constexpr UINT32 kBitrateQhd = 28000000;
    constexpr UINT32 kBitrateBase = 18000000;
    constexpr double kHighFrameRateBoost = 1.35;

    const uint64_t pixels =
        static_cast<uint64_t>((std::max)(width, 1)) *
        static_cast<uint64_t>((std::max)(height, 1));
    const UINT32 baseBitrate =
        pixels >= kFourKPixels ? kBitrate4K :
        pixels >= kQhdPixels ? kBitrateQhd :
        kBitrateBase;
    const double boost = fps >= 60 ? kHighFrameRateBoost : 1.0;
    return static_cast<UINT32>(static_cast<double>(baseBitrate) * boost + 0.5);
}

MFEncoder::MFEncoder() {}

MFEncoder::~MFEncoder() {
    finalize();
}

bool MFEncoder::configureSinkWriterLocked(
    const std::wstring& outputPath,
    IMFAttributes* writerAttrs,
    IMFMediaType* outputType,
    IMFMediaType* inputType
) {
    sinkWriter_.Reset();
    streamIndex_ = 0;

    HRESULT hr = MFCreateSinkWriterFromURL(outputPath.c_str(), nullptr, writerAttrs, &sinkWriter_);
    if (FAILED(hr)) {
        std::cerr << "WARNING: MFCreateSinkWriterFromURL failed: 0x" << std::hex << hr << std::dec << std::endl;
        sinkWriter_.Reset();
        return false;
    }

    hr = sinkWriter_->AddStream(outputType, &streamIndex_);
    if (FAILED(hr)) {
        std::cerr << "WARNING: AddStream failed: 0x" << std::hex << hr << std::dec << std::endl;
        sinkWriter_.Reset();
        return false;
    }

    hr = sinkWriter_->SetInputMediaType(streamIndex_, inputType, nullptr);
    if (FAILED(hr)) {
        std::cerr << "WARNING: SetInputMediaType failed: 0x" << std::hex << hr << std::dec << std::endl;
        sinkWriter_.Reset();
        return false;
    }

    hr = sinkWriter_->BeginWriting();
    if (FAILED(hr)) {
        std::cerr << "WARNING: BeginWriting failed: 0x" << std::hex << hr << std::dec << std::endl;
        sinkWriter_.Reset();
        return false;
    }

    return true;
}

void MFEncoder::resetGpuZeroCopyResourcesLocked() {
    lastGpuFrame_.reset();
    gpuNv12Pool_.clear();
    gpuInputView_.Reset();
    gpuInputRtv_.Reset();
    gpuInputTexture_.Reset();
    videoProcessor_.Reset();
    videoProcessorEnum_.Reset();
    videoContext_.Reset();
    videoDevice_.Reset();
    dxgiDeviceManager_.Reset();
    gpuZeroCopyEnabled_ = false;
    gpuFrameCounter_ = 0;
}

std::shared_ptr<MFEncoder::GpuNv12Surface> MFEncoder::createGpuNv12SurfaceLocked() {
    D3D11_TEXTURE2D_DESC desc = {};
    desc.Width = static_cast<UINT>(width_);
    desc.Height = static_cast<UINT>(height_);
    desc.MipLevels = 1;
    desc.ArraySize = 1;
    desc.Format = DXGI_FORMAT_NV12;
    desc.SampleDesc.Count = 1;
    desc.Usage = D3D11_USAGE_DEFAULT;
    desc.BindFlags = D3D11_BIND_RENDER_TARGET;
    desc.MiscFlags = D3D11_RESOURCE_MISC_SHARED;

    auto surface = std::make_shared<GpuNv12Surface>();
    HRESULT hr = device_->CreateTexture2D(&desc, nullptr, &surface->texture);
    if (FAILED(hr)) {
        desc.MiscFlags = 0;
        hr = device_->CreateTexture2D(&desc, nullptr, &surface->texture);
    }
    if (FAILED(hr)) {
        desc.BindFlags = 0;
        hr = device_->CreateTexture2D(&desc, nullptr, &surface->texture);
    }
    if (FAILED(hr)) {
        std::cerr << "WARNING: Failed to create GPU NV12 texture (0x" << std::hex << hr << std::dec << ")" << std::endl;
        return nullptr;
    }

    D3D11_VIDEO_PROCESSOR_OUTPUT_VIEW_DESC viewDesc = {};
    viewDesc.ViewDimension = D3D11_VPOV_DIMENSION_TEXTURE2D;
    hr = videoDevice_->CreateVideoProcessorOutputView(
        surface->texture.Get(), videoProcessorEnum_.Get(), &viewDesc, &surface->outputView);
    if (FAILED(hr)) {
        std::cerr << "WARNING: CreateVideoProcessorOutputView failed (0x" << std::hex << hr << std::dec << ")" << std::endl;
        return nullptr;
    }
    return surface;
}

bool MFEncoder::tryInitializeGpuZeroCopyLocked(
    const std::wstring& outputPath,
    IMFMediaType* outputType,
    IMFMediaType* inputType
) {
    resetGpuZeroCopyResourcesLocked();

    if (!device_ || !context_) {
        return false;
    }

    HRESULT hr = device_->QueryInterface(IID_PPV_ARGS(&videoDevice_));
    if (FAILED(hr) || !videoDevice_) {
        std::cerr << "INFO: ID3D11VideoDevice unavailable (0x" << std::hex << hr << std::dec
                  << "), falling back to CPU NV12 path" << std::endl;
        resetGpuZeroCopyResourcesLocked();
        return false;
    }

    hr = context_->QueryInterface(IID_PPV_ARGS(&videoContext_));
    if (FAILED(hr) || !videoContext_) {
        std::cerr << "INFO: ID3D11VideoContext unavailable (0x" << std::hex << hr << std::dec
                  << "), falling back to CPU NV12 path" << std::endl;
        resetGpuZeroCopyResourcesLocked();
        return false;
    }

    // 1. 创建与 WGC 共享同一 D3D11 设备的 DXGI DeviceManager，使硬件 MFT 可直接读取显存 NV12 表面
    UINT resetToken = 0;
    hr = MFCreateDXGIDeviceManager(&resetToken, &dxgiDeviceManager_);
    if (FAILED(hr) || !dxgiDeviceManager_) {
        std::cerr << "INFO: MFCreateDXGIDeviceManager failed (0x" << std::hex << hr << std::dec
                  << "), falling back to CPU NV12 path" << std::endl;
        resetGpuZeroCopyResourcesLocked();
        return false;
    }

    hr = dxgiDeviceManager_->ResetDevice(device_, resetToken);
    if (FAILED(hr)) {
        std::cerr << "INFO: IMFDXGIDeviceManager::ResetDevice failed (0x" << std::hex << hr << std::dec
                  << "), falling back to CPU NV12 path" << std::endl;
        resetGpuZeroCopyResourcesLocked();
        return false;
    }

    // 2. 配置 D3D11 VideoProcessor：桌面全量程 sRGB/BGRA -> BT.709 有限量程 (16-235) NV12
    D3D11_VIDEO_PROCESSOR_CONTENT_DESC contentDesc = {};
    contentDesc.InputFrameFormat = D3D11_VIDEO_FRAME_FORMAT_PROGRESSIVE;
    contentDesc.InputFrameRate.Numerator = static_cast<UINT>(fps_);
    contentDesc.InputFrameRate.Denominator = 1;
    contentDesc.InputWidth = static_cast<UINT>(width_);
    contentDesc.InputHeight = static_cast<UINT>(height_);
    contentDesc.OutputFrameRate.Numerator = static_cast<UINT>(fps_);
    contentDesc.OutputFrameRate.Denominator = 1;
    contentDesc.OutputWidth = static_cast<UINT>(width_);
    contentDesc.OutputHeight = static_cast<UINT>(height_);
    contentDesc.Usage = D3D11_VIDEO_USAGE_PLAYBACK_NORMAL;

    hr = videoDevice_->CreateVideoProcessorEnumerator(&contentDesc, &videoProcessorEnum_);
    if (FAILED(hr) || !videoProcessorEnum_) {
        std::cerr << "INFO: CreateVideoProcessorEnumerator failed (0x" << std::hex << hr << std::dec
                  << "), falling back to CPU NV12 path" << std::endl;
        resetGpuZeroCopyResourcesLocked();
        return false;
    }

    UINT bgraSupport = 0;
    UINT nv12Support = 0;
    if (FAILED(videoProcessorEnum_->CheckVideoProcessorFormat(DXGI_FORMAT_B8G8R8A8_UNORM, &bgraSupport)) ||
        (bgraSupport & D3D11_VIDEO_PROCESSOR_FORMAT_SUPPORT_INPUT) == 0 ||
        FAILED(videoProcessorEnum_->CheckVideoProcessorFormat(DXGI_FORMAT_NV12, &nv12Support)) ||
        (nv12Support & D3D11_VIDEO_PROCESSOR_FORMAT_SUPPORT_OUTPUT) == 0) {
        std::cerr << "INFO: GPU VideoProcessor lacks BGRA->NV12 support, falling back to CPU NV12 path" << std::endl;
        resetGpuZeroCopyResourcesLocked();
        return false;
    }

    hr = videoDevice_->CreateVideoProcessor(videoProcessorEnum_.Get(), 0, &videoProcessor_);
    if (FAILED(hr) || !videoProcessor_) {
        std::cerr << "INFO: CreateVideoProcessor failed (0x" << std::hex << hr << std::dec
                  << "), falling back to CPU NV12 path" << std::endl;
        resetGpuZeroCopyResourcesLocked();
        return false;
    }

    const RECT fullRect = {0, 0, static_cast<LONG>(width_), static_cast<LONG>(height_)};
    videoContext_->VideoProcessorSetStreamSourceRect(videoProcessor_.Get(), 0, TRUE, &fullRect);
    videoContext_->VideoProcessorSetStreamDestRect(videoProcessor_.Get(), 0, TRUE, &fullRect);
    videoContext_->VideoProcessorSetOutputTargetRect(videoProcessor_.Get(), TRUE, &fullRect);
    // 关闭显卡驱动自动锐化/对比度后处理，保证桌面文字锐利且色彩一致
    videoContext_->VideoProcessorSetStreamAutoProcessingMode(videoProcessor_.Get(), 0, FALSE);

    D3D11_VIDEO_COLOR bgColor = {};
    bgColor.RGBA.R = 0.0f;
    bgColor.RGBA.G = 0.0f;
    bgColor.RGBA.B = 0.0f;
    bgColor.RGBA.A = 1.0f;
    videoContext_->VideoProcessorSetOutputBackgroundColor(videoProcessor_.Get(), FALSE, &bgColor);

    // 显式指定输入为全量程 RGB(0-255)，输出为 BT.709 有限量程 YCbCr(16-235)，与 bt709_video.h 严格对齐
    ComPtr<ID3D11VideoContext1> videoContext1;
    if (SUCCEEDED(videoContext_.As(&videoContext1)) && videoContext1) {
        videoContext1->VideoProcessorSetStreamColorSpace1(
            videoProcessor_.Get(),
            0,
            DXGI_COLOR_SPACE_RGB_FULL_G22_NONE_P709);
        videoContext1->VideoProcessorSetOutputColorSpace1(
            videoProcessor_.Get(),
            DXGI_COLOR_SPACE_YCBCR_STUDIO_G22_LEFT_P709);
    } else {
        D3D11_VIDEO_PROCESSOR_COLOR_SPACE inputColorSpace = {};
        inputColorSpace.Usage = 0;         // Playback
        inputColorSpace.RGB_Range = 0;     // 0 = Full range (0-255)
        inputColorSpace.YCbCr_Matrix = 1;  // 1 = BT.709
        inputColorSpace.YCbCr_xvYCC = 0;
        inputColorSpace.Nominal_Range = 2; // 2 = 0-255
        videoContext_->VideoProcessorSetStreamColorSpace(videoProcessor_.Get(), 0, &inputColorSpace);

        D3D11_VIDEO_PROCESSOR_COLOR_SPACE outputColorSpace = {};
        outputColorSpace.Usage = 0;
        outputColorSpace.RGB_Range = 1;     // 1 = Studio range (16-235)
        outputColorSpace.YCbCr_Matrix = 1;  // 1 = BT.709
        outputColorSpace.YCbCr_xvYCC = 0;
        outputColorSpace.Nominal_Range = 1; // 1 = 16-235
        videoContext_->VideoProcessorSetOutputColorSpace(videoProcessor_.Get(), &outputColorSpace);
    }

    // 3. 固定尺寸 BGRA 输入纹理（显存内拷贝目标 + 窗口缩放黑边合成目标，避免逐帧重建 InputView）
    D3D11_TEXTURE2D_DESC inputDesc = {};
    inputDesc.Width = static_cast<UINT>(width_);
    inputDesc.Height = static_cast<UINT>(height_);
    inputDesc.MipLevels = 1;
    inputDesc.ArraySize = 1;
    inputDesc.Format = DXGI_FORMAT_B8G8R8A8_UNORM;
    inputDesc.SampleDesc.Count = 1;
    inputDesc.Usage = D3D11_USAGE_DEFAULT;
    inputDesc.BindFlags = D3D11_BIND_RENDER_TARGET | D3D11_BIND_SHADER_RESOURCE;

    hr = device_->CreateTexture2D(&inputDesc, nullptr, &gpuInputTexture_);
    if (FAILED(hr)) {
        inputDesc.BindFlags = D3D11_BIND_RENDER_TARGET;
        hr = device_->CreateTexture2D(&inputDesc, nullptr, &gpuInputTexture_);
    }
    if (FAILED(hr) || !gpuInputTexture_) {
        std::cerr << "INFO: Failed to create GPU BGRA input texture (0x" << std::hex << hr << std::dec
                  << "), falling back to CPU NV12 path" << std::endl;
        resetGpuZeroCopyResourcesLocked();
        return false;
    }

    hr = device_->CreateRenderTargetView(gpuInputTexture_.Get(), nullptr, &gpuInputRtv_);
    if (FAILED(hr) || !gpuInputRtv_) {
        resetGpuZeroCopyResourcesLocked();
        return false;
    }

    D3D11_VIDEO_PROCESSOR_INPUT_VIEW_DESC inputViewDesc = {};
    inputViewDesc.FourCC = 0;
    inputViewDesc.ViewDimension = D3D11_VPIV_DIMENSION_TEXTURE2D;
    inputViewDesc.Texture2D.MipSlice = 0;
    inputViewDesc.Texture2D.ArraySlice = 0;
    hr = videoDevice_->CreateVideoProcessorInputView(
        gpuInputTexture_.Get(),
        videoProcessorEnum_.Get(),
        &inputViewDesc,
        &gpuInputView_);
    if (FAILED(hr) || !gpuInputView_) {
        std::cerr << "INFO: CreateVideoProcessorInputView failed (0x" << std::hex << hr << std::dec
                  << "), falling back to CPU NV12 path" << std::endl;
        resetGpuZeroCopyResourcesLocked();
        return false;
    }

    gpuNv12Pool_.reserve(kGpuNv12PoolSize);
    for (size_t i = 0; i < kGpuNv12PoolSize; ++i) {
        auto surface = createGpuNv12SurfaceLocked();
        if (!surface) {
            resetGpuZeroCopyResourcesLocked();
            return false;
        }
        gpuNv12Pool_.push_back(std::move(surface));
    }

    // 5. 绑定 MF_SINK_WRITER_D3D_MANAGER 启动真正零拷贝硬件 SinkWriter
    ComPtr<IMFAttributes> writerAttrs;
    hr = MFCreateAttributes(&writerAttrs, 2);
    if (FAILED(hr)) {
        resetGpuZeroCopyResourcesLocked();
        return false;
    }

    writerAttrs->SetUINT32(MF_READWRITE_ENABLE_HARDWARE_TRANSFORMS, TRUE);
    // Leave throttling enabled so a slow encoder cannot accumulate overflow surfaces without backpressure.
    writerAttrs->SetUnknown(MF_SINK_WRITER_D3D_MANAGER, dxgiDeviceManager_.Get());

    if (!configureSinkWriterLocked(outputPath, writerAttrs.Get(), outputType, inputType)) {
        std::cerr << "INFO: DXGI-backed SinkWriter init failed, falling back to CPU NV12 path" << std::endl;
        resetGpuZeroCopyResourcesLocked();
        return false;
    }

    gpuZeroCopyEnabled_ = true;
    std::cerr << "INFO: MFEncoder initialized in GPU zero-copy D3D11->NV12 mode (pool="
              << gpuNv12Pool_.size() << ")" << std::endl;
    return true;
}

bool MFEncoder::initializeCpuFallbackLocked(
    const std::wstring& outputPath,
    IMFMediaType* outputType,
    IMFMediaType* inputType
) {
    ComPtr<IMFAttributes> writerAttrs;
    HRESULT hr = MFCreateAttributes(&writerAttrs, 1);
    if (FAILED(hr)) return false;

    writerAttrs->SetUINT32(MF_READWRITE_ENABLE_HARDWARE_TRANSFORMS, TRUE);

    if (!configureSinkWriterLocked(outputPath, writerAttrs.Get(), outputType, inputType)) {
        std::cerr << "ERROR: CPU fallback SinkWriter initialization failed" << std::endl;
        return false;
    }

    // 预分配 CPU 回读 Staging 纹理
    D3D11_TEXTURE2D_DESC stagingDesc = {};
    stagingDesc.Width = static_cast<UINT>(width_);
    stagingDesc.Height = static_cast<UINT>(height_);
    stagingDesc.MipLevels = 1;
    stagingDesc.ArraySize = 1;
    stagingDesc.Format = DXGI_FORMAT_B8G8R8A8_UNORM;
    stagingDesc.SampleDesc.Count = 1;
    stagingDesc.Usage = D3D11_USAGE_STAGING;
    stagingDesc.CPUAccessFlags = D3D11_CPU_ACCESS_READ;

    hr = device_->CreateTexture2D(&stagingDesc, nullptr, &stagingTexture_);
    if (FAILED(hr)) {
        std::cerr << "ERROR: Failed to create staging texture: 0x" << std::hex << hr << std::dec << std::endl;
        return false;
    }

    // WGC 窗口采集期间尺寸可能变化，先合成到固定尺寸表面再回读
    D3D11_TEXTURE2D_DESC compositeDesc = {};
    compositeDesc.Width = static_cast<UINT>(width_);
    compositeDesc.Height = static_cast<UINT>(height_);
    compositeDesc.MipLevels = 1;
    compositeDesc.ArraySize = 1;
    compositeDesc.Format = DXGI_FORMAT_B8G8R8A8_UNORM;
    compositeDesc.SampleDesc.Count = 1;
    compositeDesc.Usage = D3D11_USAGE_DEFAULT;
    compositeDesc.BindFlags = D3D11_BIND_RENDER_TARGET;

    hr = device_->CreateTexture2D(&compositeDesc, nullptr, &resizeCompositeTexture_);
    if (FAILED(hr)) {
        std::cerr << "ERROR: Failed to create resize composite texture: 0x" << std::hex << hr << std::dec << std::endl;
        return false;
    }

    hr = device_->CreateRenderTargetView(resizeCompositeTexture_.Get(), nullptr, &resizeCompositeView_);
    if (FAILED(hr)) {
        std::cerr << "ERROR: Failed to create resize composite view: 0x" << std::hex << hr << std::dec << std::endl;
        return false;
    }

    const int ySize = width_ * height_;
    const int uvSize = (width_ / 2) * (height_ / 2) * 2;
    nv12Buffer_.resize(static_cast<size_t>(ySize + uvSize));
    lastFrameBuffer_.clear();

    std::cerr << "INFO: MFEncoder initialized in CPU BGRA->NV12 fallback mode" << std::endl;
    return true;
}

bool MFEncoder::initialize(const std::wstring& outputPath, int width, int height, int fps,
                           ID3D11Device* device, ID3D11DeviceContext* context) {
    std::lock_guard<std::mutex> lock(mutex_);

    if (initialized_) return false;

    if (fps <= 0) {
        std::cerr << "ERROR: Encoder fps must be positive, got " << fps << std::endl;
        return false;
    }

    if (width % 2 != 0 || height % 2 != 0) {
        std::cerr << "ERROR: Encoder dimensions must be even, got " << width << "x" << height << std::endl;
        return false;
    }

    width_ = width;
    height_ = height;
    fps_ = fps;
    device_ = device;
    context_ = context;

    HRESULT hr = MFStartup(MF_VERSION);
    if (FAILED(hr)) {
        std::cerr << "ERROR: MFStartup failed: 0x" << std::hex << hr << std::dec << std::endl;
        return false;
    }
    mfStarted_ = true;

    auto cleanupOnFailure = [&]() {
        sinkWriter_.Reset();
        resetGpuZeroCopyResourcesLocked();
        stagingTexture_.Reset();
        resizeCompositeView_.Reset();
        resizeCompositeTexture_.Reset();
        nv12Buffer_.clear();
        lastFrameBuffer_.clear();
        if (mfStarted_) {
            MFShutdown();
            mfStarted_ = false;
        }
        return false;
    };

    // Output media type (H.264)
    ComPtr<IMFMediaType> outputType;
    hr = MFCreateMediaType(&outputType);
    if (FAILED(hr)) return cleanupOnFailure();

    outputType->SetGUID(MF_MT_MAJOR_TYPE, MFMediaType_Video);
    outputType->SetGUID(MF_MT_SUBTYPE, MFVideoFormat_H264);
    const UINT32 videoBitrate = calculateScreenRecordingBitrate(width_, height_, fps_);
    outputType->SetUINT32(MF_MT_AVG_BITRATE, videoBitrate);
    MFSetAttributeSize(outputType.Get(), MF_MT_FRAME_SIZE, width_, height_);
    MFSetAttributeRatio(outputType.Get(), MF_MT_FRAME_RATE, fps_, 1);
    MFSetAttributeRatio(outputType.Get(), MF_MT_PIXEL_ASPECT_RATIO, 1, 1);
    outputType->SetUINT32(MF_MT_INTERLACE_MODE, MFVideoInterlace_Progressive);
    hr = setBt709LimitedVideoAttributes(outputType.Get());
    if (FAILED(hr)) return cleanupOnFailure();
    std::cerr << "Encoder bitrate: " << videoBitrate << " bps for "
              << width_ << "x" << height_ << "@" << fps_ << "fps" << std::endl;

    // Input media type (NV12)
    ComPtr<IMFMediaType> inputType;
    hr = MFCreateMediaType(&inputType);
    if (FAILED(hr)) return cleanupOnFailure();

    inputType->SetGUID(MF_MT_MAJOR_TYPE, MFMediaType_Video);
    inputType->SetGUID(MF_MT_SUBTYPE, MFVideoFormat_NV12);
    MFSetAttributeSize(inputType.Get(), MF_MT_FRAME_SIZE, width_, height_);
    MFSetAttributeRatio(inputType.Get(), MF_MT_FRAME_RATE, fps_, 1);
    MFSetAttributeRatio(inputType.Get(), MF_MT_PIXEL_ASPECT_RATIO, 1, 1);
    inputType->SetUINT32(MF_MT_INTERLACE_MODE, MFVideoInterlace_Progressive);
    hr = setBt709LimitedVideoAttributes(inputType.Get());
    if (FAILED(hr)) return cleanupOnFailure();

    // 优先启用全 GPU 零拷贝（D3D11 VideoProcessor -> IMFDXGIBuffer），不支持时无缝回落到 CPU 路径
    if (!tryInitializeGpuZeroCopyLocked(outputPath, outputType.Get(), inputType.Get())) {
        if (!initializeCpuFallbackLocked(outputPath, outputType.Get(), inputType.Get())) {
            return cleanupOnFailure();
        }
    }

    firstSampleTimeHns_ = -1;
    lastSampleTimeHns_ = -1;
    initialized_ = true;
    return true;
}

bool MFEncoder::convertTextureToGpuNv12Locked(ID3D11Texture2D* texture, const GpuNv12Surface& surface) {
    if (!texture || !gpuInputTexture_ || !gpuInputView_) {
        return false;
    }

    D3D11_TEXTURE2D_DESC sourceDesc = {};
    texture->GetDesc(&sourceDesc);

    if (sourceDesc.Width == static_cast<UINT>(width_) &&
        sourceDesc.Height == static_cast<UINT>(height_)) {
        context_->CopyResource(gpuInputTexture_.Get(), texture);
    } else {
        if (!gpuInputRtv_) return false;
        const FLOAT clearColor[4] = {0.0f, 0.0f, 0.0f, 1.0f};
        context_->ClearRenderTargetView(gpuInputRtv_.Get(), clearColor);

        D3D11_BOX sourceBox = {};
        sourceBox.left = 0;
        sourceBox.top = 0;
        sourceBox.front = 0;
        sourceBox.right = (std::min)(sourceDesc.Width, static_cast<UINT>(width_));
        sourceBox.bottom = (std::min)(sourceDesc.Height, static_cast<UINT>(height_));
        sourceBox.back = 1;
        if (sourceBox.right == 0 || sourceBox.bottom == 0) return false;

        context_->CopySubresourceRegion(
            gpuInputTexture_.Get(),
            0,
            0,
            0,
            0,
            texture,
            0,
            &sourceBox);
    }

    D3D11_VIDEO_PROCESSOR_STREAM stream = {};
    stream.Enable = TRUE;
    stream.OutputIndex = 0;
    stream.InputFrameOrField = 0;
    stream.PastFrames = 0;
    stream.FutureFrames = 0;
    stream.pInputSurface = gpuInputView_.Get();

    HRESULT hr = videoContext_->VideoProcessorBlt(
        videoProcessor_.Get(),
        surface.outputView.Get(),
        gpuFrameCounter_++,
        1,
        &stream);
    if (FAILED(hr)) {
        std::cerr << "ERROR: VideoProcessorBlt failed: 0x" << std::hex << hr << std::dec << std::endl;
        return false;
    }

    // 提交 GPU 命令缓冲，确保硬件编码器立即读取到最新的 NV12 显存帧
    context_->Flush();
    return true;
}

bool MFEncoder::writeGpuNv12SampleLocked(
    const std::shared_ptr<GpuNv12Surface>& surface, int64_t timestampHns
) {
    if (!sinkWriter_) return false;
    if (fps_ <= 0) return false;

    const int64_t frameDurationHns = 10000000LL / fps_;
    if (frameDurationHns <= 0) return false;

    ComPtr<IMFMediaBuffer> buffer;
    HRESULT hr = MFCreateDXGISurfaceBuffer(
        __uuidof(ID3D11Texture2D),
        surface->texture.Get(),
        0,
        FALSE,
        &buffer);
    if (FAILED(hr) || !buffer) {
        std::cerr << "ERROR: MFCreateDXGISurfaceBuffer failed: 0x" << std::hex << hr << std::dec << std::endl;
        return false;
    }

    DWORD bufferLength = static_cast<DWORD>(width_ * height_ * 3 / 2);
    ComPtr<IMF2DBuffer> buffer2d;
    if (SUCCEEDED(buffer.As(&buffer2d)) && buffer2d) {
        DWORD contiguousLength = 0;
        if (SUCCEEDED(buffer2d->GetContiguousLength(&contiguousLength)) && contiguousLength > 0) {
            bufferLength = contiguousLength;
        }
    }
    hr = buffer->SetCurrentLength(bufferLength);
    if (FAILED(hr)) {
        std::cerr << "ERROR: DXGI buffer SetCurrentLength failed: 0x" << std::hex << hr << std::dec << std::endl;
        return false;
    }

    ComPtr<IMFTrackedSample> trackedSample;
    hr = MFCreateTrackedSample(&trackedSample);
    if (FAILED(hr)) return false;
    ComPtr<IMFSample> sample;
    hr = trackedSample.As(&sample);
    if (FAILED(hr)) return false;

    sample->AddBuffer(buffer.Get());
    sample->SetSampleTime(timestampHns);
    sample->SetSampleDuration(frameDurationHns);

    auto release = Microsoft::WRL::Make<GpuSampleRelease>(surface);
    if (!release) return false;
    hr = trackedSample->SetAllocator(release.Get(), nullptr);
    if (FAILED(hr)) return false;

    hr = sinkWriter_->WriteSample(streamIndex_, sample.Get());
    if (FAILED(hr)) {
        std::cerr << "ERROR: GPU WriteSample failed: 0x" << std::hex << hr << std::dec << std::endl;
    }
    return SUCCEEDED(hr);
}

bool MFEncoder::writeCpuFrameLocked(ID3D11Texture2D* texture, int64_t normalizedTimestampHns) {
    D3D11_TEXTURE2D_DESC sourceDesc = {};
    texture->GetDesc(&sourceDesc);

    if (sourceDesc.Width == static_cast<UINT>(width_) &&
        sourceDesc.Height == static_cast<UINT>(height_)) {
        context_->CopyResource(stagingTexture_.Get(), texture);
    } else {
        if (!resizeCompositeTexture_ || !resizeCompositeView_) return false;

        const FLOAT clearColor[4] = {0.0f, 0.0f, 0.0f, 1.0f};
        context_->ClearRenderTargetView(resizeCompositeView_.Get(), clearColor);

        D3D11_BOX sourceBox = {};
        sourceBox.left = 0;
        sourceBox.top = 0;
        sourceBox.front = 0;
        sourceBox.right = (std::min)(sourceDesc.Width, static_cast<UINT>(width_));
        sourceBox.bottom = (std::min)(sourceDesc.Height, static_cast<UINT>(height_));
        sourceBox.back = 1;

        if (sourceBox.right == 0 || sourceBox.bottom == 0) return false;

        context_->CopySubresourceRegion(
            resizeCompositeTexture_.Get(),
            0,
            0,
            0,
            0,
            texture,
            0,
            &sourceBox);
        context_->CopyResource(stagingTexture_.Get(), resizeCompositeTexture_.Get());
    }

    D3D11_MAPPED_SUBRESOURCE mapped;
    HRESULT hr = context_->Map(stagingTexture_.Get(), 0, D3D11_MAP_READ, 0, &mapped);
    if (FAILED(hr)) return false;

    const uint8_t* bgra = static_cast<const uint8_t*>(mapped.pData);
    const int bgraPitch = static_cast<int>(mapped.RowPitch);
    convertBgraToBt709LimitedNv12(bgra, bgraPitch, width_, height_, nv12Buffer_);

    context_->Unmap(stagingTexture_.Get(), 0);

    if (!lastFrameBuffer_.empty() && !extendLastFrameToLocked(normalizedTimestampHns)) {
        return false;
    }

    bool wroteSample = writeNv12SampleLocked(nv12Buffer_, normalizedTimestampHns);
    if (wroteSample) {
        lastFrameBuffer_ = nv12Buffer_;
        lastSampleTimeHns_ = normalizedTimestampHns;
    }
    return wroteSample;
}

bool MFEncoder::writeFrame(ID3D11Texture2D* texture, int64_t timestampHns) {
    std::lock_guard<std::mutex> lock(mutex_);

    if (!initialized_ || !sinkWriter_ || !texture) return false;

    int64_t normalizedTimestampHns = 0;
    normalizeWriteTimestampHnsLocked(timestampHns, normalizedTimestampHns);

    if (gpuZeroCopyEnabled_) {
        if (lastGpuFrame_ && !extendLastFrameToLocked(normalizedTimestampHns)) {
            return false;
        }

        // A surface is writable only when neither an encoder sample nor the last frame holds it.
        const auto available = std::find_if(gpuNv12Pool_.begin(), gpuNv12Pool_.end(),
            [](const auto& surface) { return surface.use_count() == 1; });
        auto surface = available != gpuNv12Pool_.end() ? *available : createGpuNv12SurfaceLocked();

        if (!surface || !convertTextureToGpuNv12Locked(texture, *surface)) {
            return false;
        }

        const bool wroteSample = writeGpuNv12SampleLocked(surface, normalizedTimestampHns);
        if (wroteSample) {
            lastGpuFrame_ = std::move(surface);
            lastSampleTimeHns_ = normalizedTimestampHns;
        }
        return wroteSample;
    }

    return writeCpuFrameLocked(texture, normalizedTimestampHns);
}

bool MFEncoder::extendLastFrameTo(int64_t timestampHns) {
    std::lock_guard<std::mutex> lock(mutex_);

    int64_t normalizedTimestampHns = 0;
    if (!normalizeTimelineTimestampHnsLocked(timestampHns, normalizedTimestampHns)) {
        return false;
    }

    return extendLastFrameToLocked(normalizedTimestampHns);
}

void MFEncoder::normalizeWriteTimestampHnsLocked(int64_t timestampHns, int64_t& normalizedTimestampHns) {
    if (firstSampleTimeHns_ < 0) {
        firstSampleTimeHns_ = timestampHns < 0 ? 0 : timestampHns;
    }

    normalizedTimestampHns = timestampHns - firstSampleTimeHns_;
    if (normalizedTimestampHns < 0) {
        normalizedTimestampHns = 0;
    }
}

bool MFEncoder::normalizeTimelineTimestampHnsLocked(
    int64_t timestampHns,
    int64_t& normalizedTimestampHns
) const {
    if (firstSampleTimeHns_ < 0) return false;

    normalizedTimestampHns = timestampHns - firstSampleTimeHns_;
    if (normalizedTimestampHns < 0) {
        normalizedTimestampHns = 0;
    }
    return true;
}

bool MFEncoder::extendLastFrameToLocked(int64_t timestampHns) {
    if (!initialized_ || !sinkWriter_) return false;
    if (gpuZeroCopyEnabled_) {
        if (!lastGpuFrame_) return false;
    } else if (lastFrameBuffer_.empty()) {
        return false;
    }
    if (lastSampleTimeHns_ < 0) return false;

    if (fps_ <= 0) return false;
    const int64_t frameDurationHns = 10000000LL / fps_;
    if (frameDurationHns <= 0) return false;
    if (timestampHns <= lastSampleTimeHns_ + frameDurationHns) {
        return true;
    }

    int64_t nextSampleTimeHns = lastSampleTimeHns_ + frameDurationHns;
    while (nextSampleTimeHns + frameDurationHns <= timestampHns) {
        const bool wrote = gpuZeroCopyEnabled_
            ? writeGpuNv12SampleLocked(lastGpuFrame_, nextSampleTimeHns)
            : writeNv12SampleLocked(lastFrameBuffer_, nextSampleTimeHns);
        if (!wrote) {
            return false;
        }
        lastSampleTimeHns_ = nextSampleTimeHns;
        nextSampleTimeHns += frameDurationHns;
    }

    return true;
}

bool MFEncoder::writeNv12SampleLocked(const std::vector<uint8_t>& frameBuffer, int64_t timestampHns) {
    if (frameBuffer.empty()) return false;
    if (fps_ <= 0) return false;

    const int64_t frameDurationHns = 10000000LL / fps_;
    if (frameDurationHns <= 0) return false;

    DWORD bufferSize = static_cast<DWORD>(frameBuffer.size());
    ComPtr<IMFMediaBuffer> buffer;
    HRESULT hr = MFCreateMemoryBuffer(bufferSize, &buffer);
    if (FAILED(hr)) return false;

    BYTE* bufferData = nullptr;
    hr = buffer->Lock(&bufferData, nullptr, nullptr);
    if (FAILED(hr)) return false;

    std::memcpy(bufferData, frameBuffer.data(), bufferSize);
    buffer->Unlock();
    buffer->SetCurrentLength(bufferSize);

    ComPtr<IMFSample> sample;
    hr = MFCreateSample(&sample);
    if (FAILED(hr)) return false;

    sample->AddBuffer(buffer.Get());
    sample->SetSampleTime(timestampHns);
    sample->SetSampleDuration(frameDurationHns);

    hr = sinkWriter_->WriteSample(streamIndex_, sample.Get());
    if (FAILED(hr)) {
        std::cerr << "ERROR: WriteSample failed: 0x" << std::hex << hr << std::dec << std::endl;
    }
    return SUCCEEDED(hr);
}

bool MFEncoder::finalize() {
    std::lock_guard<std::mutex> lock(mutex_);

    if (!initialized_) return false;
    if (!sinkWriter_) return false;

    HRESULT hr = sinkWriter_->Finalize();
    if (FAILED(hr)) {
        std::cerr << "ERROR: SinkWriter Finalize failed: 0x" << std::hex << hr << std::dec << std::endl;
    }

    initialized_ = false;
    // 先释放 SinkWriter 让硬件 MFT 解绑 DXGI 表面，再销毁 D3D11 纹理与 DeviceManager
    sinkWriter_.Reset();
    resetGpuZeroCopyResourcesLocked();
    stagingTexture_.Reset();
    resizeCompositeView_.Reset();
    resizeCompositeTexture_.Reset();
    nv12Buffer_.clear();
    lastFrameBuffer_.clear();
    nv12Buffer_.shrink_to_fit();
    lastFrameBuffer_.shrink_to_fit();
    firstSampleTimeHns_ = -1;
    lastSampleTimeHns_ = -1;
    if (mfStarted_) {
        MFShutdown();
        mfStarted_ = false;
    }
    return SUCCEEDED(hr);
}
