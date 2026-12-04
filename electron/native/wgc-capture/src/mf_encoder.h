#pragma once

#include <windows.h>
#include <mfapi.h>
#include <mfidl.h>
#include <mfreadwrite.h>
#include <d3d11.h>
#include <d3d11_1.h>
#include <wrl/client.h>
#include <memory>
#include <mutex>
#include <string>
#include <vector>

using Microsoft::WRL::ComPtr;

class MFEncoder {
public:
    MFEncoder();
    ~MFEncoder();

    bool initialize(const std::wstring& outputPath, int width, int height, int fps,
                    ID3D11Device* device, ID3D11DeviceContext* context);
    bool writeFrame(ID3D11Texture2D* texture, int64_t timestampHns);
    bool extendLastFrameTo(int64_t timestampHns);
    bool finalize();
    bool isGpuZeroCopyEnabled() const { return gpuZeroCopyEnabled_; }

private:
    static constexpr size_t kGpuNv12PoolSize = 6;
    struct GpuNv12Surface {
        ComPtr<ID3D11Texture2D> texture;
        ComPtr<ID3D11VideoProcessorOutputView> outputView;
    };
    class GpuSampleRelease;

    bool configureSinkWriterLocked(
        const std::wstring& outputPath,
        IMFAttributes* writerAttrs,
        IMFMediaType* outputType,
        IMFMediaType* inputType);
    bool tryInitializeGpuZeroCopyLocked(
        const std::wstring& outputPath,
        IMFMediaType* outputType,
        IMFMediaType* inputType);
    bool initializeCpuFallbackLocked(
        const std::wstring& outputPath,
        IMFMediaType* outputType,
        IMFMediaType* inputType);
    void resetGpuZeroCopyResourcesLocked();

    void normalizeWriteTimestampHnsLocked(int64_t timestampHns, int64_t& normalizedTimestampHns);
    bool normalizeTimelineTimestampHnsLocked(int64_t timestampHns, int64_t& normalizedTimestampHns) const;
    bool extendLastFrameToLocked(int64_t timestampHns);

    std::shared_ptr<GpuNv12Surface> createGpuNv12SurfaceLocked();
    bool convertTextureToGpuNv12Locked(ID3D11Texture2D* texture, const GpuNv12Surface& surface);
    bool writeGpuNv12SampleLocked(const std::shared_ptr<GpuNv12Surface>& surface, int64_t timestampHns);
    bool writeCpuFrameLocked(ID3D11Texture2D* texture, int64_t normalizedTimestampHns);
    bool writeNv12SampleLocked(const std::vector<uint8_t>& frameBuffer, int64_t timestampHns);

    ComPtr<IMFSinkWriter> sinkWriter_;
    ID3D11Device* device_ = nullptr;
    ID3D11DeviceContext* context_ = nullptr;

    // 零拷贝 GPU 色彩转换与 NV12 纹理池（D3D11 VideoProcessor -> IMFDXGIBuffer）
    bool gpuZeroCopyEnabled_ = false;
    ComPtr<IMFDXGIDeviceManager> dxgiDeviceManager_;
    ComPtr<ID3D11VideoDevice> videoDevice_;
    ComPtr<ID3D11VideoContext> videoContext_;
    ComPtr<ID3D11VideoProcessorEnumerator> videoProcessorEnum_;
    ComPtr<ID3D11VideoProcessor> videoProcessor_;
    ComPtr<ID3D11Texture2D> gpuInputTexture_;
    ComPtr<ID3D11RenderTargetView> gpuInputRtv_;
    ComPtr<ID3D11VideoProcessorInputView> gpuInputView_;
    std::vector<std::shared_ptr<GpuNv12Surface>> gpuNv12Pool_;
    std::shared_ptr<GpuNv12Surface> lastGpuFrame_;
    UINT gpuFrameCounter_ = 0;

    // 兜底 CPU 回读路径（仅当驱动/虚拟显卡不支持 VideoProcessor 或 DXGI DeviceManager 时启用）
    ComPtr<ID3D11Texture2D> stagingTexture_;
    ComPtr<ID3D11Texture2D> resizeCompositeTexture_;
    ComPtr<ID3D11RenderTargetView> resizeCompositeView_;
    std::vector<uint8_t> nv12Buffer_;
    std::vector<uint8_t> lastFrameBuffer_;

    DWORD streamIndex_ = 0;
    int width_ = 0;
    int height_ = 0;
    int fps_ = 60;
    int64_t firstSampleTimeHns_ = -1;
    int64_t lastSampleTimeHns_ = -1;
    bool mfStarted_ = false;
    bool initialized_ = false;
    std::mutex mutex_;
};
