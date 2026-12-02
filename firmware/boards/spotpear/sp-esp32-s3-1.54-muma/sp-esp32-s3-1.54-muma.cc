#include "wifi_board.h"
#include "codecs/es8311_audio_codec.h"
#include "display/lcd_display.h"
#include "application.h"
#include "button.h"
#include "config.h"
#include "led/single_led.h"
#include "assets/lang_config.h"
#include "settings.h"
#include <esp_log.h>
#include <driver/i2c_master.h>
#include "system_reset.h"

#include <esp_lcd_panel_io.h>
#include <esp_lcd_panel_ops.h>

#include "driver/gpio.h"
#include "driver/spi_master.h"
#include <esp_lcd_panel_vendor.h>
#include <esp_io_expander_tca9554.h>
#include <driver/spi_common.h>
#include "i2c_device.h"
#include <esp_timer.h>
#include "power_manager.h"
#include "power_save_timer.h"
#include <esp_sleep.h>
#include <driver/rtc_io.h>
#include <algorithm>
#if CONFIG_VOICELOG_MODE
#include "voicelog/voicelog.h"
#endif

#define TAG "Spotpear_esp32_s3_lcd_1_54"

class Cst816d : public I2cDevice {
public:
    struct TouchPoint_t {
        int num = 0;
        int x = -1;
        int y = -1;
    };
    Cst816d(i2c_master_bus_handle_t i2c_bus, uint8_t addr) : I2cDevice(i2c_bus, addr) {
        uint8_t chip_id = ReadReg(0xA3);
        ESP_LOGI(TAG, "Get chip ID: 0x%02X", chip_id);
        read_buffer_ = new uint8_t[6];
    }

    ~Cst816d() {
        delete[] read_buffer_;
    }

    void UpdateTouchPoint() {
        ReadRegs(0x02, read_buffer_, 6);
        tp_.num = read_buffer_[0] & 0x0F;
        tp_.x = ((read_buffer_[1] & 0x0F) << 8) | read_buffer_[2];
        tp_.y = ((read_buffer_[3] & 0x0F) << 8) | read_buffer_[4];
    }

    const TouchPoint_t& GetTouchPoint() {
        return tp_;
    }

private:
    uint8_t* read_buffer_ = nullptr;
    TouchPoint_t tp_;
};

class Spotpear_esp32_s3_lcd_1_54 : public WifiBoard {
private:
    i2c_master_bus_handle_t codec_i2c_bus_ = nullptr;
    i2c_master_bus_handle_t i2c_bus_ = nullptr;
    Button boot_button_;
    Display* display_ = nullptr;
    esp_timer_handle_t touchpad_timer_ = nullptr;
    Cst816d* cst816d_ = nullptr;
    esp_io_expander_handle_t io_expander_ = NULL;
    esp_lcd_panel_handle_t panel_ = nullptr;

    PowerManager* power_manager_ = nullptr;
    PowerSaveTimer* power_save_timer_ = nullptr;
    void InitializePowerManager() {
        power_manager_ = new PowerManager(GPIO_NUM_41);
        power_manager_->OnChargingStatusChanged([this](bool is_charging) {
            if (power_save_timer_) {
                power_save_timer_->SetEnabled(!is_charging);
            }
#if CONFIG_VOICELOG_MODE
            if (is_charging) {
                if (screen_timer_) esp_timer_stop(screen_timer_);
                if (!screen_on_) ScreenOn();
            } else if (screen_on_ && screen_timer_) {
                esp_timer_stop(screen_timer_);
                esp_timer_start_once(screen_timer_, 60ULL * 1000 * 1000);
            }
#endif
        });
    }

    void InitializePowerSaveTimer() {
        rtc_gpio_init(GPIO_NUM_3);
        rtc_gpio_set_direction(GPIO_NUM_3, RTC_GPIO_MODE_OUTPUT_ONLY);
        rtc_gpio_set_level(GPIO_NUM_3, 1);
#if CONFIG_VOICELOG_MODE
        return;
#endif

        power_save_timer_ = new PowerSaveTimer(-1, 60, 300);
        power_save_timer_->OnEnterSleepMode([this]() {
            GetDisplay()->SetPowerSaveMode(true);
            GetBacklight()->SetBrightness(1);
        });
        power_save_timer_->OnExitSleepMode([this]() {
            GetDisplay()->SetPowerSaveMode(false);
            GetBacklight()->RestoreBrightness();
        });
        power_save_timer_->OnShutdownRequest([this]() {
            ESP_LOGI(TAG, "Shutting down");
            rtc_gpio_set_level(GPIO_NUM_3, 0);
            // 启用保持功能，确保睡眠期间电平不变
            rtc_gpio_hold_en(GPIO_NUM_3);
            if (panel_) esp_lcd_panel_disp_on_off(panel_, false); //关闭显示
            esp_deep_sleep_start();
        });
        power_save_timer_->SetEnabled(true);
    }

    void InitializeCodecI2c() {
        // Initialize I2C peripheral
        i2c_master_bus_config_t i2c_bus_cfg = {
            .i2c_port = I2C_NUM_0,
            .sda_io_num = AUDIO_CODEC_I2C_SDA_PIN,
            .scl_io_num = AUDIO_CODEC_I2C_SCL_PIN,
            .clk_source = I2C_CLK_SRC_DEFAULT,
            .glitch_ignore_cnt = 7,
            .intr_priority = 0,
            .trans_queue_depth = 0,
            .flags = {
                .enable_internal_pullup = 1,
            },
        };
        ESP_ERROR_CHECK(i2c_new_master_bus(&i2c_bus_cfg, &codec_i2c_bus_));
    }

    void InitializeCodecI2c_Touch() {
        // Initialize I2C peripheral
        i2c_master_bus_config_t i2c_bus_cfg = {
            .i2c_port = I2C_NUM_1,
            .sda_io_num = TP_PIN_NUM_TP_SDA,
            .scl_io_num = TP_PIN_NUM_TP_SCL,
            .clk_source = I2C_CLK_SRC_DEFAULT,
            .glitch_ignore_cnt = 7,
            .intr_priority = 0,
            .trans_queue_depth = 0,
            .flags = {
                .enable_internal_pullup = 1,
            },
        };
        ESP_ERROR_CHECK(i2c_new_master_bus(&i2c_bus_cfg, &i2c_bus_));
    }

    static void touchpad_timer_callback(void* arg) {
        auto& board = (Spotpear_esp32_s3_lcd_1_54&)Board::GetInstance();
        auto touchpad = board.GetTouchpad();
        if (!touchpad) return;
        static bool was_touched = false;
        static int64_t touch_start_time = 0;
        const int64_t TOUCH_THRESHOLD_MS = 500;  // 触摸时长阈值，超过500ms视为长按

        touchpad->UpdateTouchPoint();
        auto touch_point = touchpad->GetTouchPoint();
        // 检测触摸开始
        if (touch_point.num > 0 && !was_touched) {
            was_touched = true;
            touch_start_time = esp_timer_get_time() / 1000; // 转换为毫秒
        }
        // 检测触摸释放
        else if (touch_point.num == 0 && was_touched) {
            was_touched = false;
            int64_t touch_duration = (esp_timer_get_time() / 1000) - touch_start_time;

            // 只有短触才触发
            if (touch_duration < TOUCH_THRESHOLD_MS) {
                auto& app = Application::GetInstance();
                if (app.GetDeviceState() == kDeviceStateStarting) {
                    board.EnterWifiConfigMode();
                    return;
                }
                app.ToggleChatState();
            }
        }
    }

    void InitializeCst816DTouchPad() {
        ESP_LOGI(TAG, "Init Cst816D");
        if (i2c_master_probe(i2c_bus_, 0x15, 50) != ESP_OK) {
            ESP_LOGW(TAG, "CST816D not found, running in non-touch mode");
            return;
        }
        cst816d_ = new Cst816d(i2c_bus_, 0x15);

        // 创建定时器，10ms 间隔
        esp_timer_create_args_t timer_args = {
            .callback = touchpad_timer_callback,
            .arg = NULL,
            .dispatch_method = ESP_TIMER_TASK,
            .name = "touchpad_timer",
            .skip_unhandled_events = true,
        };

        ESP_ERROR_CHECK(esp_timer_create(&timer_args, &touchpad_timer_));
        ESP_ERROR_CHECK(esp_timer_start_periodic(touchpad_timer_, 10 * 1000)); // 10ms = 10000us
    }

    void EnableLcdCs() {
        if(io_expander_ != NULL) {
            esp_io_expander_set_level(io_expander_, DISPLAY_SPI_CS_PIN, 0);// 置低 LCD CS
        }
    }

    void InitializeSpi() {
        spi_bus_config_t buscfg = {};
        buscfg.mosi_io_num = DISPLAY_SPI_MOSI_PIN;
        buscfg.miso_io_num = GPIO_NUM_NC;
        buscfg.sclk_io_num = DISPLAY_SPI_SCLK_PIN;
        buscfg.quadwp_io_num = GPIO_NUM_NC;
        buscfg.quadhd_io_num = GPIO_NUM_NC;
        buscfg.max_transfer_sz = DISPLAY_WIDTH * DISPLAY_HEIGHT * sizeof(uint16_t);
        ESP_ERROR_CHECK(spi_bus_initialize(SPI3_HOST, &buscfg, SPI_DMA_CH_AUTO));
    }

    void InitializeSt7789Display() {
        esp_lcd_panel_io_handle_t panel_io = nullptr;
        // 液晶屏控制IO初始化
        ESP_LOGD(TAG, "Install panel IO");
        esp_lcd_panel_io_spi_config_t io_config = {};
        io_config.cs_gpio_num = DISPLAY_SPI_CS_PIN;
        io_config.dc_gpio_num = DISPLAY_SPI_DC_PIN;
        io_config.spi_mode = 0;
        io_config.pclk_hz = 60 * 1000 * 1000;
        io_config.trans_queue_depth = 10;
        io_config.lcd_cmd_bits = 8;
        io_config.lcd_param_bits = 8;
        ESP_ERROR_CHECK(esp_lcd_new_panel_io_spi(SPI3_HOST, &io_config, &panel_io));

        // 初始化液晶屏驱动芯片ST7789
        ESP_LOGD(TAG, "Install LCD driver");
        esp_lcd_panel_dev_config_t panel_config = {};
        panel_config.reset_gpio_num = DISPLAY_SPI_RESET_PIN;
        panel_config.rgb_ele_order = LCD_RGB_ELEMENT_ORDER_RGB;
        panel_config.bits_per_pixel = 16;
        ESP_ERROR_CHECK(esp_lcd_new_panel_st7789(panel_io, &panel_config, &panel_));
        ESP_ERROR_CHECK(esp_lcd_panel_reset(panel_));
        EnableLcdCs();
        ESP_ERROR_CHECK(esp_lcd_panel_init(panel_));
        ESP_ERROR_CHECK(esp_lcd_panel_swap_xy(panel_, DISPLAY_SWAP_XY));
        ESP_ERROR_CHECK(esp_lcd_panel_mirror(panel_, DISPLAY_MIRROR_X, DISPLAY_MIRROR_Y));
        ESP_ERROR_CHECK(esp_lcd_panel_invert_color(panel_, true));

        uint8_t data_0xBB[] = { 0x38 };
        esp_lcd_panel_io_tx_param(panel_io, 0xBB, data_0xBB, sizeof(data_0xBB));

        display_ = new SpiLcdDisplay(panel_io, panel_,
                                     DISPLAY_WIDTH, DISPLAY_HEIGHT, DISPLAY_OFFSET_X, DISPLAY_OFFSET_Y, DISPLAY_MIRROR_X, DISPLAY_MIRROR_Y, DISPLAY_SWAP_XY);
    }

#if CONFIG_VOICELOG_MODE
    // ===== 随身录音（适配 Spotpear 1.54 小木马单 BOOT 键）=====
    esp_timer_handle_t screen_timer_ = nullptr;
    esp_timer_handle_t click_timer_ = nullptr;
    esp_timer_handle_t power_timer_ = nullptr;
    esp_timer_handle_t shutdown_timer_ = nullptr;
    bool screen_on_ = true;
    bool boot_lit_ = true;
    static constexpr int kLowChecks = 3;
    static constexpr int kSleepLevel = 10;
    static constexpr int kBootMinLevel = 15;
    static constexpr int64_t kFlushBeforeOffMs = 30000;
    int brightness_ = 50;
    int shown_level_ = -1;
    bool shown_charging_ = false;
    int low_count_ = 0;
    bool powering_off_ = false;
    int64_t power_off_at_ = 0;

    void ToggleRecording() {
        auto& voicelog = Voicelog::GetInstance();
        const int enroll = voicelog.GetEnrollState();
        if (enroll == Voicelog::kEnrollRecording) return;
        bool on = !voicelog.IsRecording();
        if (enroll != Voicelog::kEnrollNone) {
            voicelog.ClearEnrollResult();
            on = true;
        }
        voicelog.SetRecording(on);
        Application::GetInstance().Schedule(
            [on]() { Application::GetInstance().GetAudioService().EnableVoiceProcessing(on); });
        ScreenOn();
    }

    void ScreenOn(int ms = 60000) {
        if (!screen_on_ && panel_) esp_lcd_panel_disp_sleep(panel_, false);
        screen_on_ = true;
        Voicelog::GetInstance().SetScreenOn(true);
        if (boot_lit_) GetBacklight()->SetBrightness(brightness_);
        if (screen_timer_) {
            esp_timer_stop(screen_timer_);
            if (power_manager_ && !power_manager_->ChargingPin() && ms > 0) {
                esp_timer_start_once(screen_timer_, (uint64_t)ms * 1000);
            }
        }
    }

    void ScreenOff() {
        if (screen_timer_) esp_timer_stop(screen_timer_);
        screen_on_ = false;
        Voicelog::GetInstance().SetScreenOn(false);
        GetBacklight()->SetBrightness(0);
        if (panel_) esp_lcd_panel_disp_sleep(panel_, true);
    }

    void RevealBootScreen() {
        if (boot_lit_) return;
        boot_lit_ = true;
        if (screen_on_) GetBacklight()->SetBrightness(brightness_);
    }

    void InitializeVoicelogButtons() {
        esp_timer_create_args_t scr_args = {};
        scr_args.callback = [](void* arg) {
            auto* self = static_cast<Spotpear_esp32_s3_lcd_1_54*>(arg);
            if (!self->powering_off_ && self->power_manager_ && !self->power_manager_->ChargingPin()) {
                self->ScreenOff();
            }
        };
        scr_args.arg = this;
        scr_args.name = "screen_off";
        esp_timer_create(&scr_args, &screen_timer_);

        esp_timer_create_args_t click_args = {};
        click_args.callback = [](void* arg) {
            auto* self = static_cast<Spotpear_esp32_s3_lcd_1_54*>(arg);
            auto state = Application::GetInstance().GetDeviceState();
            if (state == kDeviceStateWifiConfiguring || state == kDeviceStateUpgrading) {
                self->ScreenOn(10 * 60 * 1000);
                return;
            }
            if (!self->screen_on_) {
                self->ScreenOn();
                auto& vl = Voicelog::GetInstance();
                if (vl.GetEnrollState() == Voicelog::kEnrollOk || vl.GetEnrollState() == Voicelog::kEnrollFail) {
                    vl.ClearEnrollResult();
                    if (vl.IsRecording()) {
                        Application::GetInstance().Schedule(
                            []() { Application::GetInstance().GetAudioService().EnableVoiceProcessing(true); });
                    }
                }
                return;
            }
            self->ToggleRecording();
        };
        click_args.arg = this;
        click_args.name = "single_click";
        esp_timer_create(&click_args, &click_timer_);

        // 单 BOOT 键交互：
        // - 单击：熄屏时点亮；亮屏时开始/停止录音
        // - 双击：直接录 15 秒声纹（「我」）
        // - 三击：切换「随身录音机」/「电脑局域网无线话筒」
        // - 长按：进入手机配网热点（192.168.4.1，配 Wi-Fi 与 Custom OTA URL）
        boot_button_.OnClick([this]() {
            esp_timer_stop(click_timer_);
            esp_timer_start_once(click_timer_, 400 * 1000);
        });
        boot_button_.OnDoubleClick([this]() {
            esp_timer_stop(click_timer_);
            Voicelog::GetInstance().StartEnroll();
            ScreenOn(60000);
        });
        boot_button_.OnMultipleClick([this]() {
            esp_timer_stop(click_timer_);
            Voicelog::GetInstance().ToggleUse();
            ScreenOn(60000);
        }, 3);
        boot_button_.OnLongPress([this]() {
            ESP_LOGI(TAG, "BOOT 长按：进入配网热点");
            esp_timer_stop(click_timer_);
            ScreenOn(10 * 60 * 1000);
            EnterWifiConfigMode();
        });
    }

    void DeepSleep() {
        ESP_LOGW(TAG, "电量用完，深睡关机：按 BOOT 或插电醒来");
        GetBacklight()->SetBrightness(0);
        if (panel_) esp_lcd_panel_disp_on_off(panel_, false);
        gpio_reset_pin(DISPLAY_BACKLIGHT_PIN);
        gpio_set_direction(DISPLAY_BACKLIGHT_PIN, GPIO_MODE_OUTPUT);
        gpio_set_level(DISPLAY_BACKLIGHT_PIN, DISPLAY_BACKLIGHT_OUTPUT_INVERT ? 1 : 0);
        gpio_hold_en(DISPLAY_BACKLIGHT_PIN);
        rtc_gpio_set_level(GPIO_NUM_3, 0);
        rtc_gpio_hold_en(GPIO_NUM_3);
        gpio_deep_sleep_hold_en();
        esp_sleep_enable_ext0_wakeup(BOOT_BUTTON_GPIO, 0);
        rtc_gpio_pullup_en(BOOT_BUTTON_GPIO);
        rtc_gpio_pulldown_dis(BOOT_BUTTON_GPIO);
        esp_deep_sleep_start();
    }

    void PowerOffLowBattery(int delay_ms) {
        if (powering_off_) return;
        powering_off_ = true;
        power_off_at_ = esp_timer_get_time() / 1000;
        ESP_LOGW(TAG, "电量用完，%d 毫秒后深睡", delay_ms);
        Voicelog::GetInstance().ShowPowerOff();
        ScreenOn(kFlushBeforeOffMs + 5000);
        esp_timer_start_once(shutdown_timer_, (uint64_t)delay_ms * 1000);
    }

    void InitializePowerGuard() {
        esp_timer_create_args_t off_args = {};
        off_args.callback = [](void* arg) {
            auto* self = static_cast<Spotpear_esp32_s3_lcd_1_54*>(arg);
            if (self->power_manager_->ChargingPin()) {
                ESP_LOGI(TAG, "插上电了，不睡，重启接着录");
                esp_restart();
            }
            self->power_manager_->SampleNow();
            if ((int)self->power_manager_->GetBatteryLevel() > kBootMinLevel) {
                ESP_LOGI(TAG, "电量已回升（%u%%），取消低电关机", (unsigned)self->power_manager_->GetBatteryLevel());
                self->powering_off_ = false;
                return;
            }
            if (!Voicelog::GetInstance().Drained() &&
                esp_timer_get_time() / 1000 - self->power_off_at_ < kFlushBeforeOffMs) {
                esp_timer_start_once(self->shutdown_timer_, 1000 * 1000);
                return;
            }
            self->DeepSleep();
        };
        off_args.arg = this;
        off_args.name = "power_off";
        esp_timer_create(&off_args, &shutdown_timer_);

        esp_timer_create_args_t args = {};
        args.callback = [](void* arg) {
            auto* self = static_cast<Spotpear_esp32_s3_lcd_1_54*>(arg);
            const bool charging = self->power_manager_->ChargingPin();
            auto& voicelog = Voicelog::GetInstance();
            voicelog.SetPlugged(charging);
            voicelog.SetBatteryAdc((int)self->power_manager_->AdcAverage());
            if (!charging && (int)self->power_manager_->GetBatteryLevel() <= kSleepLevel) {
                if (++self->low_count_ >= kLowChecks) self->PowerOffLowBattery(4000);
            } else {
                self->low_count_ = 0;
            }
        };
        args.arg = this;
        args.name = "power_guard";
        esp_timer_create(&args, &power_timer_);
        esp_timer_start_periodic(power_timer_, 5ULL * 1000 * 1000);

        power_manager_->SampleNow();
        const bool charging = power_manager_->ChargingPin();
        const int level = (int)power_manager_->GetBatteryLevel();
        Voicelog::GetInstance().SetPlugged(charging);
        Voicelog::GetInstance().SetBatteryAdc((int)power_manager_->AdcAverage());
        ESP_LOGI(TAG, "开机电量 %d%%（ADC %u），%s", level, (unsigned)power_manager_->AdcAverage(),
                 charging ? "在充电" : "没充电");
        if (!charging && screen_timer_) {
            esp_timer_start_once(screen_timer_, 60ULL * 1000 * 1000);
        }
        if (!charging && level < kBootMinLevel) PowerOffLowBattery(5000);
    }
#endif

    void InitializeButtons() {
#if CONFIG_VOICELOG_MODE
        InitializeVoicelogButtons();
        return;
#endif
        boot_button_.OnClick([this]() {
            auto& app = Application::GetInstance();
            if (app.GetDeviceState() == kDeviceStateStarting) {
                EnterWifiConfigMode();
                return;
            }
            app.ToggleChatState();
        });
    }

public:

    Spotpear_esp32_s3_lcd_1_54() : boot_button_(BOOT_BUTTON_GPIO) {
        // 深睡唤醒时先解除所有 GPIO 保持，避免背光脚和 GPIO_NUM_3 电源锁存被永久锁死
        gpio_deep_sleep_hold_dis();
        gpio_hold_dis(DISPLAY_BACKLIGHT_PIN);
        rtc_gpio_hold_dis(GPIO_NUM_3);
#if CONFIG_VOICELOG_MODE
        boot_lit_ = false;
        GetBacklight();
#else
        gpio_set_direction(TP_PIN_NUM_TP_INT, GPIO_MODE_INPUT);
        int level = gpio_get_level(TP_PIN_NUM_TP_INT);
        if (level == 1) {
            InitializeCodecI2c_Touch();
            InitializeCst816DTouchPad();
        }
#endif
        InitializePowerSaveTimer();
        InitializeCodecI2c();
        InitializeSpi();
        InitializePowerManager();
        InitializeSt7789Display();
        InitializeButtons();
#if CONFIG_VOICELOG_MODE
        brightness_ = Settings("voicelog", false).GetInt("bright", brightness_);
        Voicelog::GetInstance().SetFirstFrameHook([this]() { RevealBootScreen(); });
        InitializePowerGuard();
#else
        GetBacklight()->RestoreBrightness();
#endif
    }

    virtual Led* GetLed() override {
        static SingleLed led_strip(BUILTIN_LED_GPIO);
        return &led_strip;
    }

    virtual Display* GetDisplay() override {
        return display_;
    }

    virtual AudioCodec* GetAudioCodec() override {
        static Es8311AudioCodec audio_codec(codec_i2c_bus_, I2C_NUM_0, AUDIO_INPUT_SAMPLE_RATE, AUDIO_OUTPUT_SAMPLE_RATE,
            AUDIO_I2S_GPIO_MCLK, AUDIO_I2S_GPIO_BCLK, AUDIO_I2S_GPIO_WS, AUDIO_I2S_GPIO_DOUT, AUDIO_I2S_GPIO_DIN,
            AUDIO_CODEC_PA_PIN, AUDIO_CODEC_ES8311_ADDR);
        return &audio_codec;
    }

    virtual Backlight* GetBacklight() override {
        static PwmBacklight backlight(DISPLAY_BACKLIGHT_PIN, DISPLAY_BACKLIGHT_OUTPUT_INVERT);
        return &backlight;
    }

    Cst816d* GetTouchpad() {
        return cst816d_;
    }

    virtual bool GetBatteryLevel(int& level, bool& charging, bool& discharging) override {
#if CONFIG_VOICELOG_MODE
        charging = power_manager_->ChargingPin();
        discharging = !charging;
        const int raw = (int)power_manager_->GetBatteryLevel();
        if (shown_level_ < 0 || charging != shown_charging_) {
            shown_level_ = raw;
            shown_charging_ = charging;
        } else {
            shown_level_ = charging ? std::max(shown_level_, raw) : std::min(shown_level_, raw);
        }
        level = shown_level_;
        return true;
#endif
        static bool last_discharging = false;
        charging = power_manager_->IsCharging();
        discharging = power_manager_->IsDischarging();
        if (discharging != last_discharging && power_save_timer_) {
            power_save_timer_->SetEnabled(discharging);
            last_discharging = discharging;
        }
        level = power_manager_->GetBatteryLevel();
        return true;
    }

    virtual void SetPowerSaveLevel(PowerSaveLevel level) override {
        if (level != PowerSaveLevel::LOW_POWER && power_save_timer_) {
            power_save_timer_->WakeUp();
        }
        WifiBoard::SetPowerSaveLevel(level);
    }
};

DECLARE_BOARD(Spotpear_esp32_s3_lcd_1_54);
