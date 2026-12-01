// 话筒模式：在局域网里找 Mac 上的接收程序，把 Opus 直接送过去。
// 不进云端日记的队列。发现用 UDP 19720，声音用 TCP。
//
// 板子每秒广播 4 字节 "VLQ1"。
// 电脑回 "VLA1" + 端口(uint16 大端) + 名字长度(1 字节) + 名字（最多 32 字节，ASCII）。
// 连上以后每帧：长度(uint16 大端) + Opus。16 kHz 单声道，一帧 60 ms。
#include "voicelog.h"

#include <errno.h>
#include <fcntl.h>
#include <unistd.h>

#include <arpa/inet.h>
#include <esp_log.h>
#include <esp_netif.h>
#include <esp_timer.h>
#include <lwip/sockets.h>

#include <cstring>

#include "settings.h"
#include "wifi_manager.h"

#define TAG "Voicelog"

namespace {
constexpr int kDiscPort = 19720;
constexpr int kMaxFrame = 400;
constexpr int kQueueMax = 6;
constexpr int64_t kHostTtlMs = 5000;

int64_t NowMs() { return esp_timer_get_time() / 1000; }

void CloseFd(int& fd) {
    if (fd >= 0) close(fd);
    fd = -1;
}

int TcpConnect(uint32_t ip, uint16_t port) {
    int fd = socket(AF_INET, SOCK_STREAM, IPPROTO_TCP);
    if (fd < 0) return -1;
    int one = 1;
    setsockopt(fd, IPPROTO_TCP, TCP_NODELAY, &one, sizeof(one));
    int flags = fcntl(fd, F_GETFL, 0);
    fcntl(fd, F_SETFL, flags | O_NONBLOCK);
    sockaddr_in addr = {};
    addr.sin_family = AF_INET;
    addr.sin_port = htons(port);
    addr.sin_addr.s_addr = ip;
    int rc = connect(fd, reinterpret_cast<sockaddr*>(&addr), sizeof(addr));
    if (rc < 0 && errno != EINPROGRESS) {
        close(fd);
        return -1;
    }
    fd_set wset;
    FD_ZERO(&wset);
    FD_SET(fd, &wset);
    struct timeval wait = {.tv_sec = 1, .tv_usec = 500000};
    rc = select(fd + 1, nullptr, &wset, nullptr, &wait);
    int err = 0;
    socklen_t len = sizeof(err);
    if (rc <= 0 || getsockopt(fd, SOL_SOCKET, SO_ERROR, &err, &len) < 0 || err != 0) {
        close(fd);
        return -1;
    }
    fcntl(fd, F_SETFL, flags);
    struct timeval snd = {.tv_sec = 0, .tv_usec = 400000};
    setsockopt(fd, SOL_SOCKET, SO_SNDTIMEO, &snd, sizeof(snd));
    return fd;
}

bool SendAll(int fd, const uint8_t* p, size_t n) {
    while (n > 0) {
        int w = send(fd, p, n, 0);
        if (w <= 0) return false;
        p += w;
        n -= (size_t)w;
    }
    return true;
}
}  // namespace

void Voicelog::MicTaskEntry(void* arg) { static_cast<Voicelog*>(arg)->MicTask(); }

void Voicelog::MicFeed(const uint8_t* data, size_t n) {
    if (data == nullptr || n == 0 || n > kMaxFrame) return;
    std::lock_guard<std::mutex> lock(mic_mu_);
    while (mic_q_.size() >= kQueueMax) mic_q_.pop_front();
    mic_q_.emplace_back(data, data + n);
}

void Voicelog::CycleMac() {
    std::string next;
    {
        std::lock_guard<std::mutex> lock(mic_mu_);
        if (hosts_.size() < 2) {
            ESP_LOGI(TAG, "附近 %u 台电脑，不用换", (unsigned)hosts_.size());
            return;
        }
        int cur = 0;
        for (int i = 0; i < (int)hosts_.size(); i++) {
            if (hosts_[i].name == mac_saved_) cur = i;
        }
        next = hosts_[(cur + 1) % (int)hosts_.size()].name;
        mac_saved_ = next;
    }
    Settings("voicelog", true).SetString("mac", next);
    mic_epoch_.fetch_add(1);
    ESP_LOGI(TAG, "话筒改连 %s", next.c_str());
}

void Voicelog::MicTask() {
    int udp = -1;
    int tcp = -1;
    int epoch = mic_epoch_.load();
    int64_t next_probe = 0;
    std::string linked;
    while (true) {
        const bool want = mode_.load() == kMic && !power_off_.load() &&
                          WifiManager::GetInstance().IsConnected();
        if (!want) {
            CloseFd(udp);
            CloseFd(tcp);
            {
                std::lock_guard<std::mutex> lock(mic_mu_);
                hosts_.clear();
                mic_q_.clear();
                mac_shown_.clear();
                mac_on_ = false;
            }
            linked.clear();
            vTaskDelay(pdMS_TO_TICKS(300));
            continue;
        }
        if (mic_epoch_.load() != epoch) {
            epoch = mic_epoch_.load();
            CloseFd(tcp);
            linked.clear();
        }

        const int64_t now = NowMs();
        if (udp < 0) {
            udp = socket(AF_INET, SOCK_DGRAM, IPPROTO_UDP);
            if (udp >= 0) {
                int yes = 1;
                setsockopt(udp, SOL_SOCKET, SO_BROADCAST, &yes, sizeof(yes));
                struct timeval rcv = {.tv_sec = 0, .tv_usec = 200000};
                setsockopt(udp, SOL_SOCKET, SO_RCVTIMEO, &rcv, sizeof(rcv));
                sockaddr_in any = {};
                any.sin_family = AF_INET;
                any.sin_addr.s_addr = htonl(INADDR_ANY);
                if (bind(udp, reinterpret_cast<sockaddr*>(&any), sizeof(any)) != 0) CloseFd(udp);
            }
        }
        if (udp >= 0 && now >= next_probe) {
            next_probe = now + 1000;
            uint32_t targets[2] = {htonl(INADDR_BROADCAST), htonl(INADDR_BROADCAST)};
            int ntarget = 1;
            esp_netif_t* netif = esp_netif_get_handle_from_ifkey("WIFI_STA_DEF");
            esp_netif_ip_info_t info = {};
            if (netif && esp_netif_get_ip_info(netif, &info) == ESP_OK && info.ip.addr != 0) {
                targets[1] = info.ip.addr | ~info.netmask.addr;
                if (targets[1] != targets[0]) ntarget = 2;
            }
            const char query[4] = {'V', 'L', 'Q', '1'};
            for (int i = 0; i < ntarget; i++) {
                sockaddr_in to = {};
                to.sin_family = AF_INET;
                to.sin_port = htons(kDiscPort);
                to.sin_addr.s_addr = targets[i];
                sendto(udp, query, sizeof(query), 0, reinterpret_cast<sockaddr*>(&to), sizeof(to));
            }
            for (int i = 0; i < 4; i++) {
                uint8_t buf[64];
                sockaddr_in from = {};
                socklen_t from_len = sizeof(from);
                int n = recvfrom(udp, buf, sizeof(buf), 0, reinterpret_cast<sockaddr*>(&from), &from_len);
                if (n < 7 || memcmp(buf, "VLA1", 4) != 0) {
                    if (n < 0) break;
                    continue;
                }
                const uint16_t port = (uint16_t)((buf[4] << 8) | buf[5]);
                const int name_len = buf[6];
                if (port == 0 || name_len <= 0 || name_len > 32 || n < 7 + name_len) continue;
                std::string name(reinterpret_cast<char*>(buf + 7), name_len);
                std::lock_guard<std::mutex> lock(mic_mu_);
                Voicelog::MicHost* host = nullptr;
                for (auto& h : hosts_) {
                    if (h.name == name) host = &h;
                }
                if (host == nullptr) {
                    hosts_.push_back({});
                    host = &hosts_.back();
                    host->name = name;
                    ESP_LOGI(TAG, "发现电脑 %s", name.c_str());
                }
                host->ip = from.sin_addr.s_addr;
                host->port = port;
                host->seen_ms = NowMs();
            }
            const int64_t fresh = NowMs();
            std::lock_guard<std::mutex> lock(mic_mu_);
            for (auto it = hosts_.begin(); it != hosts_.end();) {
                if (fresh - it->seen_ms > kHostTtlMs) it = hosts_.erase(it);
                else ++it;
            }
            if (mac_saved_.empty() && !hosts_.empty()) {
                mac_saved_ = hosts_[0].name;
                Settings("voicelog", true).SetString("mac", mac_saved_);
            }
        }

        MicHost pick;
        bool have = false;
        {
            std::lock_guard<std::mutex> lock(mic_mu_);
            for (const auto& h : hosts_) {
                if (h.name == mac_saved_) {
                    pick = h;
                    have = true;
                }
            }
            if (!have && mac_saved_.empty() && !hosts_.empty()) {
                pick = hosts_[0];
                have = true;
            }
            mac_shown_ = have ? pick.name : mac_saved_;
            mac_on_ = tcp >= 0 && have && linked == pick.name;
        }
        if (!have) {
            CloseFd(tcp);
            linked.clear();
            vTaskDelay(pdMS_TO_TICKS(100));
            continue;
        }
        if (tcp < 0 || linked != pick.name) {
            CloseFd(tcp);
            linked.clear();
            tcp = TcpConnect(pick.ip, pick.port);
            if (tcp >= 0) {
                linked = pick.name;
                std::lock_guard<std::mutex> lock(mic_mu_);
                mac_on_ = true;
                mac_shown_ = pick.name;
                ESP_LOGI(TAG, "话筒连上 %s", pick.name.c_str());
            }
        }
        if (tcp < 0) {
            vTaskDelay(pdMS_TO_TICKS(200));
            continue;
        }
        std::deque<std::vector<uint8_t>> batch;
        {
            std::lock_guard<std::mutex> lock(mic_mu_);
            batch.swap(mic_q_);
            mac_on_ = true;
        }
        bool ok = true;
        for (const auto& frame : batch) {
            uint8_t hdr[2] = {(uint8_t)(frame.size() >> 8), (uint8_t)frame.size()};
            if (!SendAll(tcp, hdr, 2) || !SendAll(tcp, frame.data(), frame.size())) {
                ok = false;
                break;
            }
        }
        if (!ok) {
            ESP_LOGW(TAG, "话筒断开 %s", linked.c_str());
            CloseFd(tcp);
            linked.clear();
            std::lock_guard<std::mutex> lock(mic_mu_);
            mac_on_ = false;
        } else if (batch.empty()) {
            vTaskDelay(pdMS_TO_TICKS(20));
        }
    }
}
