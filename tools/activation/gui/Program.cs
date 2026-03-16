using System.Net.Http.Headers;
using System.Security.Cryptography;
using System.Text;
using System.Text.Json;
using System.Text.RegularExpressions;
using System.Windows.Forms;

namespace QSysActivationTool.Gui;

internal static class Program
{
    [STAThread]
    private static void Main()
    {
        Application.SetHighDpiMode(HighDpiMode.SystemAware);
        Application.EnableVisualStyles();
        Application.SetCompatibleTextRenderingDefault(false);
        Application.Run(new MainForm());
    }
}

internal sealed class MainForm : Form
{
    private static readonly HttpClient Http = new();
    private static readonly Regex BranchCodeRx = new("^[A-Z0-9][A-Z0-9_-]{1,24}$", RegexOptions.Compiled);

    private readonly TextBox txtKeyOutDir = new() { Width = 520 };
    private readonly TextBox txtPrivateKey = new() { Width = 520 };
    private readonly TextBox txtInstallId = new() { Width = 240 };
    private readonly TextBox txtBranchCode = new() { Width = 120 };
    private readonly TextBox txtLicenseId = new() { Width = 200 };
    private readonly TextBox txtBranchName = new() { Width = 220 };
    private readonly TextBox txtIssuer = new() { Width = 150, Text = "provider" };
    private readonly NumericUpDown numDays = new() { Width = 100, Minimum = 1, Maximum = 3650, Value = 365 };
    private readonly TextBox txtIssuedToken = new() { Multiline = true, ScrollBars = ScrollBars.Vertical, Width = 980, Height = 110 };
    private readonly TextBox txtServerUrl = new() { Width = 280, Text = "http://127.0.0.1:3000" };
    private readonly TextBox txtAuthorizeToken = new() { Multiline = true, ScrollBars = ScrollBars.Vertical, Width = 980, Height = 90 };
    private readonly TextBox txtResponse = new() { Multiline = true, ScrollBars = ScrollBars.Vertical, Width = 980, Height = 120, ReadOnly = true };

    public MainForm()
    {
        Text = "QSys Activation Tool (GUI)";
        Width = 1040;
        Height = 820;
        StartPosition = FormStartPosition.CenterScreen;

        var baseDir = Path.Combine(AppContext.BaseDirectory, "activation-keys");
        txtKeyOutDir.Text = baseDir;
        txtPrivateKey.Text = Path.Combine(baseDir, "private_key.pem");
        txtBranchCode.Text = "MOA";

        var root = new FlowLayoutPanel
        {
            Dock = DockStyle.Fill,
            FlowDirection = FlowDirection.TopDown,
            WrapContents = false,
            AutoScroll = true,
            Padding = new Padding(10),
        };
        Controls.Add(root);

        root.Controls.Add(SectionHeader("1) Generate Keypair"));
        root.Controls.Add(Row("Output Folder", txtKeyOutDir, Btn("Browse", (_, _) => BrowseFolder(txtKeyOutDir)), Btn("Generate", (_, _) => GenerateKeypair())));

        root.Controls.Add(SectionHeader("2) Issue Activation Token (RS256)"));
        root.Controls.Add(Row("Private Key", txtPrivateKey, Btn("Browse", (_, _) => BrowseFile(txtPrivateKey))));
        root.Controls.Add(Row("Install ID", txtInstallId, new Label(), new Label()));
        root.Controls.Add(Row4("Branch Code", txtBranchCode, "License ID", txtLicenseId));
        root.Controls.Add(Row4("Branch Name", txtBranchName, "Issuer", txtIssuer));
        root.Controls.Add(Row("Validity Days", numDays, Btn("Issue Token", (_, _) => IssueToken()), Btn("Copy Token", (_, _) => CopyToken())));
        root.Controls.Add(txtIssuedToken);

        root.Controls.Add(SectionHeader("3) Authorize Branch Installation"));
        root.Controls.Add(Row("Server URL", txtServerUrl, Btn("Authorize", async (_, _) => await AuthorizeAsync())));
        root.Controls.Add(txtAuthorizeToken);
        root.Controls.Add(txtResponse);
    }

    private static Label SectionHeader(string text)
        => new() { Text = text, AutoSize = true, Font = new System.Drawing.Font("Segoe UI", 10, System.Drawing.FontStyle.Bold), Padding = new Padding(0, 8, 0, 4) };

    private static Button Btn(string text, EventHandler onClick)
    {
        var b = new Button { Text = text, AutoSize = true };
        b.Click += onClick;
        return b;
    }

    private static Control Row(string label, Control c1, Control? c2 = null, Control? c3 = null)
    {
        var p = new FlowLayoutPanel { AutoSize = true, WrapContents = false, Margin = new Padding(0, 2, 0, 2) };
        p.Controls.Add(new Label { Text = label, Width = 120, TextAlign = System.Drawing.ContentAlignment.MiddleLeft, Padding = new Padding(0, 8, 0, 0) });
        p.Controls.Add(c1);
        if (c2 != null) p.Controls.Add(c2);
        if (c3 != null) p.Controls.Add(c3);
        return p;
    }

    private static Control Row4(string l1, Control c1, string l2, Control c2)
    {
        var p = new FlowLayoutPanel { AutoSize = true, WrapContents = false, Margin = new Padding(0, 2, 0, 2) };
        p.Controls.Add(new Label { Text = l1, Width = 120, TextAlign = System.Drawing.ContentAlignment.MiddleLeft, Padding = new Padding(0, 8, 0, 0) });
        p.Controls.Add(c1);
        p.Controls.Add(new Label { Text = l2, Width = 90, TextAlign = System.Drawing.ContentAlignment.MiddleLeft, Padding = new Padding(12, 8, 0, 0) });
        p.Controls.Add(c2);
        return p;
    }

    private static void BrowseFolder(TextBox target)
    {
        using var dlg = new FolderBrowserDialog();
        if (Directory.Exists(target.Text)) dlg.SelectedPath = target.Text;
        if (dlg.ShowDialog() == DialogResult.OK) target.Text = dlg.SelectedPath;
    }

    private static void BrowseFile(TextBox target)
    {
        using var dlg = new OpenFileDialog { Filter = "PEM files|*.pem|All files|*.*" };
        if (File.Exists(target.Text)) dlg.FileName = target.Text;
        if (dlg.ShowDialog() == DialogResult.OK) target.Text = dlg.FileName;
    }

    private void GenerateKeypair()
    {
        var outDir = txtKeyOutDir.Text.Trim();
        if (string.IsNullOrWhiteSpace(outDir)) throw new InvalidOperationException("Output folder is required.");
        Directory.CreateDirectory(outDir);

        using var rsa = RSA.Create(3072);
        var privatePem = rsa.ExportPkcs8PrivateKeyPem();
        var publicPem = rsa.ExportSubjectPublicKeyInfoPem();
        var publicJwk = new
        {
            kty = "RSA",
            alg = "RS256",
            use = "sig",
            n = ToBase64Url(rsa.ExportParameters(false).Modulus ?? Array.Empty<byte>()),
            e = ToBase64Url(rsa.ExportParameters(false).Exponent ?? Array.Empty<byte>()),
        };

        var privatePath = Path.Combine(outDir, "private_key.pem");
        var publicPemPath = Path.Combine(outDir, "public_key.pem");
        var publicJsonPath = Path.Combine(outDir, "public_key.json");

        File.WriteAllText(privatePath, privatePem, new UTF8Encoding(false));
        File.WriteAllText(publicPemPath, publicPem, new UTF8Encoding(false));
        File.WriteAllText(publicJsonPath, JsonSerializer.Serialize(publicJwk, new JsonSerializerOptions { WriteIndented = true }), new UTF8Encoding(false));
        txtPrivateKey.Text = privatePath;

        MessageBox.Show(
            "Keypair generated.\n\n" +
            "Private: " + privatePath + "\n" +
            "Public PEM: " + publicPemPath + "\n" +
            "Public JWK: " + publicJsonPath + "\n\n" +
            @"Copy public key to C:\ProgramData\QSysLocal\activation\ on branch machine.",
            "Success",
            MessageBoxButtons.OK,
            MessageBoxIcon.Information
        );
    }

    private void IssueToken()
    {
        var privateKeyPath = txtPrivateKey.Text.Trim();
        if (!File.Exists(privateKeyPath)) throw new InvalidOperationException("Private key file not found.");

        var installId = txtInstallId.Text.Trim();
        var branchCode = txtBranchCode.Text.Trim().ToUpperInvariant();
        var licenseId = txtLicenseId.Text.Trim();
        var branchName = txtBranchName.Text.Trim();
        var issuer = txtIssuer.Text.Trim();
        var days = (int)numDays.Value;

        if (string.IsNullOrWhiteSpace(installId)) throw new InvalidOperationException("Install ID is required.");
        if (string.IsNullOrWhiteSpace(licenseId)) throw new InvalidOperationException("License ID is required.");
        if (!BranchCodeRx.IsMatch(branchCode)) throw new InvalidOperationException("Invalid branch code format.");
        if (branchCode == "DEV" || branchCode == "UNASSIGNED") throw new InvalidOperationException("Branch code DEV/UNASSIGNED is reserved and not allowed.");
        if (string.IsNullOrWhiteSpace(issuer)) issuer = "provider";

        var issuedAt = DateTimeOffset.UtcNow.ToUnixTimeMilliseconds();
        var expiresAt = DateTimeOffset.UtcNow.AddDays(days).ToUnixTimeMilliseconds();

        var payload = new
        {
            typ = "QSYS_ACTIVATION",
            alg = "RS256",
            installId,
            branchCode,
            branchName,
            licenseId,
            issuer,
            issuedAt,
            expiresAt,
        };

        var payloadJson = JsonSerializer.Serialize(payload);
        var payloadBytes = Encoding.UTF8.GetBytes(payloadJson);
        using var rsa = RSA.Create();
        rsa.ImportFromPem(File.ReadAllText(privateKeyPath));
        var sig = rsa.SignData(payloadBytes, HashAlgorithmName.SHA256, RSASignaturePadding.Pkcs1);

        var token = ToBase64Url(payloadBytes) + "." + ToBase64Url(sig);
        txtIssuedToken.Text = token;
        txtAuthorizeToken.Text = token;
    }

    private void CopyToken()
    {
        var token = txtIssuedToken.Text.Trim();
        if (string.IsNullOrWhiteSpace(token))
            throw new InvalidOperationException("No token to copy. Issue token first.");
        Clipboard.SetText(token);
        MessageBox.Show("Token copied to clipboard.", "Copied", MessageBoxButtons.OK, MessageBoxIcon.Information);
    }

    private async Task AuthorizeAsync()
    {
        var serverUrl = txtServerUrl.Text.Trim().TrimEnd('/');
        var token = txtAuthorizeToken.Text.Trim();
        if (string.IsNullOrWhiteSpace(serverUrl)) throw new InvalidOperationException("Server URL is required.");
        if (string.IsNullOrWhiteSpace(token)) throw new InvalidOperationException("Activation token is required.");

        txtResponse.Text = "Submitting token...";
        var first = await PostTokenAsync(serverUrl + "/api/provider/activate", token);
        if (first.statusCode == 409)
        {
            var second = await PostTokenAsync(serverUrl + "/api/provider/renew", token);
            txtResponse.Text =
                $"Activation endpoint:\r\nHTTP {first.statusCode}\r\n{first.body}\r\n\r\n" +
                $"Renewal endpoint:\r\nHTTP {second.statusCode}\r\n{second.body}";
            return;
        }
        txtResponse.Text = $"HTTP {first.statusCode}\r\n\r\n{first.body}";
    }

    private static async Task<(int statusCode, string body)> PostTokenAsync(string endpoint, string token)
    {
        var body = JsonSerializer.Serialize(new { token });
        using var req = new HttpRequestMessage(HttpMethod.Post, endpoint);
        req.Content = new StringContent(body, Encoding.UTF8, "application/json");
        req.Headers.Accept.Clear();
        req.Headers.Accept.Add(new MediaTypeWithQualityHeaderValue("application/json"));
        using var res = await Http.SendAsync(req);
        var respText = await res.Content.ReadAsStringAsync();
        return ((int)res.StatusCode, respText);
    }

    private static string ToBase64Url(byte[] bytes)
        => Convert.ToBase64String(bytes).TrimEnd('=').Replace('+', '-').Replace('/', '_');
}
